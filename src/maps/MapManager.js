import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { MapVariables } from '../config/MapVariables.js';
import { checkCircleBoxCollision } from '../engine/Collision.js';

// One shared unit box geometry for every wall: walls just get scaled. Keeps
// geometry memory flat no matter how many blocks a map uses.
const wallGeo = new THREE.BoxGeometry(1, 1, 1);

// Shared jump-pad assets: pads are identical apart from placement.
const padGeo = new THREE.CylinderGeometry(3, 3, 1, 16);
const padMat = new THREE.MeshStandardMaterial({ color: 0x8a8a8a, emissive: 0x2a2a2a });

const SUNK_Y = -5;   // mesh center when flushed into the floor (top at y=0)
const RAISED_Y = 5;  // mesh center when fully blocking (top at y=10)
const lightGeo = new THREE.BoxGeometry(2, 1, 2);

// ---- Viscous liquid shader for the orange danger zones ----
// Slow, heavy domain-warped noise reads as thick goo: deep amber folds, glossy
// sheen, fat bubbles that swell and pop, and a raised rim around the pool.
const LIQUID_VERT = `
varying vec2 vUv;
void main() {
    vUv = uv;
    gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;
const LIQUID_FRAG = `
uniform float uTime;
uniform float uState;   // 0 recovery (calm), 1 warn (telegraph), 2 active
uniform float uFlash;   // 0..1 telegraph pulse / active throb
uniform vec2 uSize;     // world size / blob scale
varying vec2 vUv;

float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}
float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}
float fbm(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 4; i++) {
        v += a * vnoise(p);
        p = p * 2.03 + vec2(11.7, 5.3);
        a *= 0.5;
    }
    return v;
}

void main() {
    float flow = mix(1.0, 1.8, clamp(uState, 0.0, 2.0) * 0.5);
    float t = uTime * flow;
    vec2 p = vUv * uSize;

    // Heavy domain warp: thick folds creep slowly instead of rippling fast.
    vec2 q = vec2(fbm(p + vec2(0.0, t * 0.10)), fbm(p + vec2(5.2, 1.3) - t * 0.08));
    vec2 r = vec2(fbm(p + 2.6 * q + vec2(1.7, 9.2) + t * 0.12),
                  fbm(p + 2.6 * q + vec2(8.3, 2.8) - t * 0.10));
    float f = fbm(p * 1.15 + 2.2 * r + vec2(0.0, t * 0.05));

    float depth = smoothstep(0.22, 0.82, f);
    float thick = smoothstep(0.55, 0.90, f + 0.25 * r.x);
    float sheen = smoothstep(0.68, 0.92, fbm((p + 1.5 * r) * 1.9 + vec2(t * 0.06, 0.0)));

    // Fat bubbles that swell and pop slowly.
    float bp = fbm(p * 2.4 + vec2(0.0, -t * 0.22) + 0.4 * q);
    float bubble = smoothstep(0.80, 0.87, bp) * (1.0 - smoothstep(0.90, 0.96, bp));

    // Pool edge: a thick raised rim that catches the light.
    float edge = min(min(vUv.x, 1.0 - vUv.x), min(vUv.y, 1.0 - vUv.y));
    float rim = smoothstep(0.0, 0.10, edge);
    float rimLight = (1.0 - smoothstep(0.0, 0.10, edge)) * 0.6;

    vec3 deep  = vec3(0.11, 0.028, 0.0);
    vec3 amber = vec3(0.86, 0.30, 0.03);
    vec3 hot   = vec3(1.0, 0.66, 0.20);
    vec3 pale  = vec3(1.0, 0.88, 0.62);

    float energy = 1.0 + uFlash * 0.6 + (uState > 1.5 ? 0.25 : 0.0);
    vec3 col = mix(deep, amber, depth * energy);
    col = mix(col, hot, thick * 0.75 * energy);
    col = mix(col, pale, sheen * 0.55 + rimLight * 0.35);
    col = mix(col, vec3(1.0, 0.82, 0.45), bubble * 0.8);

    // Active hazard burns redder; recovery is calm and dim.
    if (uState > 1.5) col = mix(col, vec3(1.0, 0.22, 0.05), 0.35);
    if (uState < 0.5) col *= 0.72;

    float alpha = mix(0.55, 0.94, rim) * (0.82 + 0.15 * sheen + uFlash * 0.15);
    gl_FragColor = vec4(col, clamp(alpha, 0.0, 1.0));
}
`;

export class MapManager {
    constructor(scene) {
        this.scene = scene;
        this.obstacles = [];
        this.jumpPads = [];
        this.crushers = [];
        this.securityDoors = [];
        this.hazards = [];
        this.hazardSpeed = 1;
        this._hzAcc = 0;
        this.config = null;
        this.mazeTimer = 0;
        this.navDirty = true;
        this.gates = [];
        // Obstacles the KILLER collides with: everything except sliding gates.
        // Gates are killer-only doors - the killer walks straight through them,
        // survivors still bounce off (and get shoved by) them.
        this.killerObstacles = [];
        // One merged mesh per wall colour (see buildStaticWalls).
        this.mergedWalls = [];
    }

    loadMap(mapName) {
        this.obstacles.forEach(obs => this.scene.remove(obs.mesh));
        this.jumpPads.forEach(pad => this.scene.remove(pad.mesh));
        this.hazards.forEach(h => {
            this.scene.remove(h.mesh);
            h.mesh.geometry.dispose();
            h.mesh.material.dispose();
        });
        if (this.floor) { this.scene.remove(this.floor); this.floor.geometry.dispose(); this.floor.material.dispose(); this.floor = null; }
        this.securityDoors.forEach(door => {
            this.scene.remove(door.light);
            door.light.material.dispose();
        });
        for (const m of this.mergedWalls) {
            this.scene.remove(m);
            m.geometry.dispose();
            m.material.dispose();
        }
        this.mergedWalls = [];
        this.obstacles = [];
        this.jumpPads = [];
        this.crushers = [];
        this.securityDoors = [];
        this.hazards = [];
        this.hazardSpeed = 1;
        this._hzAcc = 0;
        this.navDirty = true;

        this.config = MapVariables[mapName] || MapVariables['Open Field'];

        const floorGeo = new THREE.PlaneGeometry(200, 200);
        const floorMat = new THREE.MeshStandardMaterial({ color: 0x2a2a2a });
        const floor = new THREE.Mesh(floorGeo, floorMat);
        floor.rotation.x = -Math.PI / 2;
        floor.receiveShadow = true;
        this.scene.add(floor);
        this.floor = floor;

        this.addWall(-100, -100, 200, 5, true);
        this.addWall(-100, 95, 200, 5, true);
        this.addWall(-100, -100, 5, 200, true);
        this.addWall(95, -100, 5, 200, true);

        if (mapName === 'Open Field') {
            // Sparse low cover, still very much an open field.
            this.addWall(-72, -42, 30, 6);
            this.addWall(42, -42, 30, 6);
            this.addWall(-72, 36, 30, 6);
            this.addWall(42, 36, 30, 6);
            this.addWall(-9, -9, 18, 18);
            this.addWall(-42, 0, 8, 8);
            this.addWall(34, 0, 8, 8);
            // Two periodic danger zones cut the north and south lanes: the fast
            // direct path is risky, the long way around cover is safe.
            this.addHazard(-16, -52, 32, 10);
            this.addHazard(-16, 42, 32, 10);
        }
        else if (mapName === 'Box Arena') {
            // Symmetric arena: big central block, four corner blocks, four gates.
            this.addWall(-15, -15, 30, 30);
            this.addWall(-76, -76, 18, 18);
            this.addWall(58, -76, 18, 18);
            this.addWall(-76, 58, 18, 18);
            this.addWall(58, 58, 18, 18);
            this.addWall(-11, -72, 22, 6);
            this.addWall(-11, 66, 22, 6);
            this.addWall(-72, -11, 6, 22);
            this.addWall(66, -11, 6, 22);
            // Free-standing pillars break line of sight in the open lanes.
            this.addWall(-34, -34, 8, 8);
            this.addWall(26, -34, 8, 8);
            this.addWall(-34, 26, 8, 8);
            this.addWall(26, 26, 8, 8);
        }
        else if (mapName === 'Maze Mania') {
            this.generateMaze();
        }
        else if (mapName === 'Crusher Hall') {
            this.addWall(-7, -7, 14, 14);
            this.addWall(-84, -55, 14, 34);
            this.addWall(70, 21, 14, 34);
            this.spawnCrushers();
        }
        else if (mapName === 'Redline Facility') {
            this.buildRedlineFacility();
        }

        if (this.config.jumpPadCount > 0) {
            this.spawnJumpPads(this.config.jumpPadCount);
        }

        this.buildStaticWalls();

        this.gates = this.obstacles.filter(o => o.slide);
        this.killerObstacles = this.gates.length
            ? this.obstacles.filter(o => !o.slide)
            : this.obstacles;
    }

    // Collapse every static wall into one mesh per colour. The scene used to
    // hold a mesh AND a material per block (~75 materials for ~9k triangles,
    // submitted once per split-screen viewport), so the renderer was draw-call
    // bound: this is the single biggest render-side win. Crushers and sliding
    // gates keep their own mesh (they move / recolour). Obstacles also keep
    // their original mesh object - just detached from the scene - because
    // collision code reads obs.mesh.position.y for the wall top.
    buildStaticWalls() {
        const groups = new Map();
        for (const obs of this.obstacles) {
            if (obs.isCrusher || obs.isDoor || obs.slide || !obs.mesh) continue;
            const color = obs.mesh.material.color.getHex();
            let list = groups.get(color);
            if (!list) { list = []; groups.set(color, list); }
            list.push(obs);
        }

        for (const [color, list] of groups) {
            if (list.length < 2) continue;
            const parts = list.map(obs => {
                const g = wallGeo.clone();
                g.scale(obs.mesh.scale.x, obs.mesh.scale.y, obs.mesh.scale.z);
                g.translate(obs.mesh.position.x, obs.mesh.position.y, obs.mesh.position.z);
                return g;
            });
            const merged = mergeGeometries(parts, false);
            parts.forEach(p => p.dispose());
            if (!merged) continue;

            const mesh = new THREE.Mesh(merged, new THREE.MeshStandardMaterial({ color }));
            mesh.castShadow = false;   // characters are the only casters now
            mesh.receiveShadow = true;
            this.scene.add(mesh);
            this.mergedWalls.push(mesh);

            for (const obs of list) {
                this.scene.remove(obs.mesh);      // detached, position kept
                obs.mesh.material.dispose();
            }
        }
    }

    // ---- Crusher Hall gimmick ----
    // Crushers cycle: sink flush with the floor (walk-over shortcut) -> rise
    // again (crushing anyone standing inside) -> block -> warn -> sink.

    spawnCrushers() {
        const cfg = this.config.crusher;
        if (!cfg) return;
        const spots = [
            [-45, -35], [0, -35], [45, -35],
            [-45, 35], [0, 35], [45, 35]
        ];
        for (let i = 0; i < spots.length; i++) {
            const [cx, cz] = spots[i];
            const s = cfg.size;
            const x = cx - s / 2;
            const z = cz - s / 2;

            const mat = new THREE.MeshStandardMaterial({ color: 0x4a4a4a, emissive: 0x000000 });
            const mesh = new THREE.Mesh(wallGeo, mat);
            mesh.scale.set(s, 10, s);
            mesh.position.set(cx, SUNK_Y, cz);
            mesh.castShadow = false; // map geometry never casts - characters do
            mesh.receiveShadow = true;
            this.scene.add(mesh);

            const obs = {
                x, z, w: s, d: s, mesh,
                isBorder: false, isMaze: false,
                isCrusher: true, sunk: true
            };
            this.obstacles.push(obs);

            const sunkTicks = Math.max(30, cfg.period - cfg.riseTicks - cfg.raisedTicks - cfg.warnTicks - cfg.sinkTicks);
            // Alternating sequence: even crushers (left/centre/right top row) rise
            // first, then odd ones half a period later. Small offsets inside each
            // group make a moving wall of danger instead of one simultaneous slam.
            const group = i % 2;
            const inGroup = Math.floor(i / 2);
            const offset = group * Math.floor(sunkTicks * 0.5) + inGroup * 14;
            this.crushers.push({
                obs,
                state: 'sunk',
                timer: Math.max(30, sunkTicks - offset),
                sunkTicks,
                group
            });
        }
        this.navDirty = true;
    }

    updateCrushers(players, audio) {
        const cfg = this.config.crusher;
        if (!cfg || this.crushers.length === 0) return;

        for (const c of this.crushers) {
            c.timer--;
            const mesh = c.obs.mesh;
            const mat = mesh.material;

            if (c.state === 'sunk') {
                if (c.timer <= 0) {
                    c.state = 'rising';
                    c.timer = cfg.riseTicks;
                    this.crusherSlam(c, cfg, players, audio);
                }
            }
            else if (c.state === 'rising') {
                const t = 1 - Math.max(0, c.timer) / cfg.riseTicks;
                mesh.position.y = SUNK_Y + (RAISED_Y - SUNK_Y) * t;
                if (c.timer <= 0) {
                    mesh.position.y = RAISED_Y;
                    c.state = 'raised';
                    c.timer = cfg.raisedTicks;
                    c.obs.sunk = false;
                    this.navDirty = true;
                }
            }
            else if (c.state === 'raised') {
                if (c.timer <= 0) {
                    c.state = 'warn';
                    c.timer = cfg.warnTicks;
                }
            }
            else if (c.state === 'warn') {
                // Flash red as a telegraph.
                mat.emissive.setHex((c.timer >> 2) & 1 ? 0x881111 : 0x220000);
                if (c.timer <= 0) {
                    c.state = 'sinking';
                    c.timer = cfg.sinkTicks;
                }
            }
            else if (c.state === 'sinking') {
                const t = 1 - Math.max(0, c.timer) / cfg.sinkTicks;
                mesh.position.y = RAISED_Y + (SUNK_Y - RAISED_Y) * t;
                mat.emissive.setHex(0x000000);
                if (c.timer <= 0) {
                    mesh.position.y = SUNK_Y;
                    c.state = 'sunk';
                    // Small random variation so the safe window never becomes a
                    // fixed memorised pattern.
                    c.timer = Math.max(40, c.sunkTicks + Math.floor(Math.random() * 36) - 18);
                    c.obs.sunk = true;
                    this.navDirty = true;
                }
            }
        }
    }

    // The instant a crusher starts rising: crush + launch anyone caught inside.
    crusherSlam(c, cfg, players, audio) {
        const obs = c.obs;
        let slammed = false;
        if (players) {
            for (const p of players) {
                if (p.health <= 0 || p.escaped) continue;
                const px = p.mesh.position.x;
                const pz = p.mesh.position.z;
                if (px < obs.x || px > obs.x + obs.w || pz < obs.z || pz > obs.z + obs.d) continue;
                if (p.mesh.position.y > 10) continue; // already airborne above it
                p.takeDamage(cfg.damage, null);
                if (p.health > 0) {
                    p.vertVel = cfg.knockUp;
                    slammed = true;
                }
            }
        }
        if (audio && this.config.sfx?.slam && (slammed || players?.some?.(p => p.health > 0 &&
            Math.abs(p.mesh.position.x - (obs.x + obs.w / 2)) < 60 &&
            Math.abs(p.mesh.position.z - (obs.z + obs.d / 2)) < 60))) {
            audio.playSfx('Map', this.config.sfx.slam);
        }
    }

    generateMaze() {
        const gridSize = 8;
        const cellSize = 24;
        const thickness = 3;
        const span = gridSize * cellSize;
        const offset = -span / 2;

        const V = Array.from({ length: gridSize }, () => new Array(gridSize - 1).fill(true));
        const H = Array.from({ length: gridSize - 1 }, () => new Array(gridSize).fill(true));

        const removeEdge = (c1, r1, c2, r2) => {
            if (c1 === c2) H[Math.min(r1, r2)][c1] = false;
            else V[r1][Math.min(c1, c2)] = false;
        };

        const visited = Array.from({ length: gridSize }, () => new Array(gridSize).fill(false));
        const stack = [[0, 0]];
        visited[0][0] = true;
        while (stack.length > 0) {
            const [c, r] = stack[stack.length - 1];
            const neighbors = [[c - 1, r], [c + 1, r], [c, r - 1], [c, r + 1]]
                .filter(([nc, nr]) => nc >= 0 && nc < gridSize && nr >= 0 && nr < gridSize && !visited[nr][nc]);
            if (neighbors.length === 0) { stack.pop(); continue; }
            const [nc, nr] = neighbors[Math.floor(Math.random() * neighbors.length)];
            removeEdge(c, r, nc, nr);
            visited[nr][nc] = true;
            stack.push([nc, nr]);
        }

        for (let r = 0; r < gridSize; r++) {
            for (let c = 0; c < gridSize; c++) {
                const open = [];
                const closed = [];
                if (c > 0) (V[r][c - 1] ? closed : open).push(['v', r, c - 1]);
                if (c < gridSize - 1) (V[r][c] ? closed : open).push(['v', r, c]);
                if (r > 0) (H[r - 1][c] ? closed : open).push(['h', r - 1, c]);
                if (r < gridSize - 1) (H[r][c] ? closed : open).push(['h', r, c]);
                if (open.length <= 1 && closed.length > 0 && Math.random() < 0.75) {
                    const [kind, er, ec] = closed[Math.floor(Math.random() * closed.length)];
                    if (kind === 'v') V[er][ec] = false; else H[er][ec] = false;
                }
            }
        }

        for (let r = 0; r < gridSize; r++) {
            for (let c = 0; c < gridSize - 1; c++) {
                if (V[r][c]) {
                    this.addWall(offset + (c + 1) * cellSize - thickness / 2, offset + r * cellSize, thickness, cellSize, false, 0x555555, true);
                }
            }
        }
        for (let r = 0; r < gridSize - 1; r++) {
            for (let c = 0; c < gridSize; c++) {
                if (H[r][c]) {
                    this.addWall(offset + c * cellSize, offset + (r + 1) * cellSize - thickness / 2, cellSize, thickness, false, 0x555555, true);
                }
            }
        }

        const gates = this.obstacles.filter(o => o.isMaze);
        for (let i = gates.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [gates[i], gates[j]] = [gates[j], gates[i]];
        }
        const gateCount = Math.min(6, gates.length);
        for (let i = 0; i < gateCount; i++) {
            const obs = gates[i];
            const vertical = obs.w < obs.d;
            obs.slide = {
                axis: vertical ? 'x' : 'z',
                center: vertical ? obs.x + obs.w / 2 : obs.z + obs.d / 2,
                // Travel is measured from the doorway (offset 0 = closed). Open
                // slides the gate one full cell sideways, flush against the next
                // wall line, so the doorway is completely clear.
                amp: cellSize - thickness,
                // Gates hold open, travel shut, hold closed, then travel open:
                // predictable windows that both teams can plan around.
                state: 'open',
                timer: 120 + Math.floor(Math.random() * 180),
                openTicks: 180,
                closedTicks: 150,
                travelTicks: 60,
                jitter: 60,
                offset: -(cellSize - thickness)
            };
            obs.mesh.material.color.setHex(0x7d838c); // plain steel door, not a hazard colour
        }
    }

    // ---- Reusable timed hazard (danger zone) ----
    // States: recovery (safe) -> warn (flashing telegraph) -> active (effect)
    // -> recovery. Survivors inside an active zone are slowed and make noise;
    // the killer is unaffected, so zones are navigation decisions, not damage.
    addHazard(x, z, w, d) {
        const hz = this.config.hazard || {};
        const geo = new THREE.BoxGeometry(w, 0.3, d);
        const mat = new THREE.ShaderMaterial({
            uniforms: {
                uTime: { value: Math.random() * 20 },
                uState: { value: 0 },
                uFlash: { value: 0 },
                uSize: { value: new THREE.Vector2(w / 12, d / 12) }
            },
            vertexShader: LIQUID_VERT,
            fragmentShader: LIQUID_FRAG,
            transparent: true,
            depthWrite: false,
            side: THREE.DoubleSide
        });
        const mesh = new THREE.Mesh(geo, mat);
        mesh.position.set(x + w / 2, 0.2, z + d / 2);
        this.scene.add(mesh);
        this.hazards.push({
            x, z, w, d, mesh, mat,
            state: 'recovery',
            timer: 90 + Math.floor(Math.random() * 180),
            warnTicks: hz.warnTicks || 90,
            activeTicks: hz.activeTicks || 90,
            recoveryTicks: hz.recoveryTicks || 180,
            slow: hz.slow || 0.7
        });
    }

    updateHazards(players, audio) {
        if (this.hazards.length === 0) return;
        for (const h of this.hazards) {
            h.timer--;
            const u = h.mat.uniforms;
            // Liquid flow speed only: the accumulator in update() already runs
            // this function hazardSpeed times per tick, so scaling here too
            // was double-applying the escalation boost.
            u.uTime.value += 0.016;
            if (h.state === 'recovery') {
                u.uState.value = 0;
                u.uFlash.value = 0;
                if (h.timer <= 0) { h.state = 'warn'; h.timer = h.warnTicks; }
            } else if (h.state === 'warn') {
                u.uState.value = 1;
                u.uFlash.value = ((h.timer >> 3) & 1) ? 1 : 0;
                if (h.timer <= 0) {
                    h.state = 'active';
                    h.timer = h.activeTicks;
                    u.uState.value = 2;
                    u.uFlash.value = 0.2;
                    if (audio && this.config.sfx?.zap) {
                        const near = players?.some(p => p.health > 0 &&
                            Math.hypot(p.mesh.position.x - (h.x + h.w / 2), p.mesh.position.z - (h.z + h.d / 2)) < 70);
                        if (near) audio.playSfx('Map', this.config.sfx.zap);
                    }
                }
            } else {
                u.uState.value = 2;
                u.uFlash.value = 0.18 + 0.18 * ((h.timer >> 2) & 1);
                if (h.timer <= 0) {
                    h.state = 'recovery';
                    h.timer = h.recoveryTicks + Math.floor(Math.random() * 60);
                }
            }
            if (h.state === 'active' && players) {
                for (const p of players) {
                    if (p.health <= 0 || p.escaped) continue;
                    if (checkCircleBoxCollision(p.mesh.position.x, p.mesh.position.z, p.size, h.x, h.z, h.w, h.d)) {
                        p.hazardSlowFrames = 2;
                        p.hazardSlowMult = h.slow;
                    }
                }
            }
        }
    }

    // ---- Redline Facility: security lockdown ----
    // A ring of shutters around the central security room plus two on the main
    // corridors. Every shutter warns, drops, holds, then rises on its own
    // staggered timer, so routes keep changing without ever sealing a player in.

    buildRedlineFacility() {
        // Central security room, with openings north, south and east.
        this.addWall(-22, -22, 14, 4);
        this.addWall(8, -22, 14, 4);
        this.addWall(-22, 18, 14, 4);
        this.addWall(8, 18, 14, 4);
        this.addWall(-22, -22, 4, 44);
        this.addWall(18, -22, 4, 14);
        this.addWall(18, 8, 4, 14);

        // Main north corridor (one shutter, one open gap) and south corridor.
        this.addWall(-88, -62, 54, 4);
        this.addWall(-10, -62, 50, 4);
        this.addWall(60, -62, 28, 4);
        this.addWall(-88, 56, 28, 4);
        this.addWall(-44, 56, 54, 4);
        this.addWall(34, 56, 54, 4);

        // Flanking machine blocks: cover and smaller open rooms.
        this.addWall(-88, -34, 14, 14);
        this.addWall(74, -34, 14, 14);
        this.addWall(-88, 20, 14, 14);
        this.addWall(74, 20, 14, 14);

        this.addSecurityDoor(-8, -22, 16, 4);
        this.addSecurityDoor(-8, 18, 16, 4);
        this.addSecurityDoor(18, -8, 4, 16);
        this.addSecurityDoor(-34, -62, 24, 4);
        this.addSecurityDoor(10, 56, 24, 4);
    }

    addSecurityDoor(x, z, w, d) {
        const cfg = this.config.securityDoors;
        const mat = new THREE.MeshStandardMaterial({ color: 0x4a4a4a, emissive: 0x000000 });
        const mesh = new THREE.Mesh(wallGeo, mat);
        mesh.scale.set(w, 10, d);
        // Shutters start open: sunk flush with the floor.
        mesh.position.set(x + w / 2, SUNK_Y, z + d / 2);
        mesh.castShadow = false;
        mesh.receiveShadow = true;
        this.scene.add(mesh);

        const lightMat = new THREE.MeshStandardMaterial({ color: 0x2a0a0a, emissive: 0x000000 });
        const light = new THREE.Mesh(lightGeo, lightMat);
        light.position.set(x + w / 2, 11.5, z + d / 2);
        this.scene.add(light);

        const obs = {
            x, z, w, d, mesh,
            isBorder: false, isMaze: false,
            isDoor: true, sunk: true
        };
        this.obstacles.push(obs);

        const i = this.securityDoors.length;
        const cycle = cfg.openTicks + cfg.closedTicks + cfg.transitionTicks * 2;
        this.securityDoors.push({
            obs, light,
            state: 'open',
            // Spread the phases across a whole cycle so the shutters never all
            // drop at once.
            timer: cfg.openTicks + Math.round(i * cycle / 5),
            warned: false
        });
        this.navDirty = true;
    }

    updateSecurityDoors(players, audio) {
        const cfg = this.config.securityDoors;
        if (!cfg || this.securityDoors.length === 0) return;

        for (const door of this.securityDoors) {
            door.timer--;
            const mesh = door.obs.mesh;
            const mat = mesh.material;
            const lightMat = door.light.material;

            if (door.state === 'open') {
                if (door.timer <= 0) {
                    door.state = 'warn';
                    door.timer = cfg.warnTicks;
                    door.warned = false;
                }
            }
            else if (door.state === 'warn') {
                // Flash red before the shutter drops.
                lightMat.emissive.setHex((door.timer >> 3) & 1 ? 0xcc1111 : 0x220000);
                if (!door.warned) {
                    door.warned = true;
                    if (audio && this.config.sfx?.doorWarn) {
                        const cx = door.obs.x + door.obs.w / 2;
                        const cz = door.obs.z + door.obs.d / 2;
                        const near = players?.some(p => p.health > 0 &&
                            Math.hypot(p.mesh.position.x - cx, p.mesh.position.z - cz) < 70);
                        if (near) audio.playSfx('Map', this.config.sfx.doorWarn);
                    }
                }
                if (door.timer <= 0) {
                    door.state = 'closing';
                    door.timer = cfg.transitionTicks;
                }
            }
            else if (door.state === 'closing') {
                const t = 1 - Math.max(0, door.timer) / cfg.transitionTicks;
                mesh.position.y = SUNK_Y + (RAISED_Y - SUNK_Y) * t;
                lightMat.emissive.setHex(0xcc1111);
                if (door.timer <= 0) {
                    mesh.position.y = RAISED_Y;
                    door.obs.sunk = false;
                    door.state = 'closed';
                    door.timer = cfg.closedTicks;
                    this.navDirty = true;
                }
            }
            else if (door.state === 'closed') {
                if (door.timer <= 0) {
                    door.state = 'opening';
                    door.timer = cfg.transitionTicks;
                }
            }
            else if (door.state === 'opening') {
                const t = 1 - Math.max(0, door.timer) / cfg.transitionTicks;
                mesh.position.y = RAISED_Y + (SUNK_Y - RAISED_Y) * t;
                lightMat.emissive.setHex(0x000000);
                if (door.timer <= 0) {
                    mesh.position.y = SUNK_Y;
                    door.obs.sunk = true;
                    door.state = 'open';
                    door.timer = cfg.openTicks;
                    this.navDirty = true;
                }
            }
        }
    }

    update(players, killers, audio) {
        // Hazards speed up after the escalation point. Accumulate so 1.35 runs
        // the hazard timers ~35% faster without changing any tick-based config.
        this._hzAcc += this.hazardSpeed;
        let steps = 0;
        while (this._hzAcc >= 1 && steps < 3) {
            this._hzAcc -= 1;
            steps++;
            if (this.crushers.length > 0) this.updateCrushers(players, audio);
            if (this.securityDoors.length > 0) this.updateSecurityDoors(players, audio);
            if (this.hazards.length > 0) this.updateHazards(players, audio);
        }

        const gates = this.gates;
        if (gates.length === 0) return;

        this.mazeTimer++;

        for (let obs of gates) {
            const s = obs.slide;
            s.timer--;
            let target = s.offset;
            if (s.state === 'open') {
                if (s.timer <= 0) { s.state = 'closing'; s.timer = s.travelTicks; }
            } else if (s.state === 'closing') {
                const t = 1 - Math.max(0, s.timer) / s.travelTicks;
                const e = t * t * (3 - 2 * t);
                target = -s.amp + s.amp * e;
                if (s.timer <= 0) { s.state = 'closed'; target = 0; s.timer = s.closedTicks + Math.floor(Math.random() * s.jitter); }
            } else if (s.state === 'closed') {
                if (s.timer <= 0) { s.state = 'opening'; s.timer = s.travelTicks; }
            } else if (s.state === 'opening') {
                const t = 1 - Math.max(0, s.timer) / s.travelTicks;
                const e = t * t * (3 - 2 * t);
                target = -s.amp * e;
                if (s.timer <= 0) { s.state = 'open'; target = -s.amp; s.timer = s.openTicks + Math.floor(Math.random() * s.jitter); }
            }
            s.offset = target;
            const pos = s.center + target;

            let delta;
            if (s.axis === 'x') {
                delta = pos - (obs.x + obs.w / 2);
                obs.x += delta;
                obs.mesh.position.x += delta;
            } else {
                delta = pos - (obs.z + obs.d / 2);
                obs.z += delta;
                obs.mesh.position.z += delta;
            }
            if (delta !== 0) this.navDirty = true;

            this.pushBodies(obs, delta, players);
            // Note: never push killers - gates are killer-only doors, so the
            // killer's own collision list (killerObstacles) skips them entirely.

            // A gate has reached a stop when it is fully open or fully shut.
            const atStop = Math.abs(target) > s.amp - 0.5 || Math.abs(target) < 0.5;
            if (atStop) {
                if (!s.atExtreme) {
                    s.atExtreme = true;
                    if (audio && this.config.sfx?.blockSink) {
                        const near = players.some(p => p.health > 0 &&
                            Math.hypot(p.mesh.position.x - obs.x, p.mesh.position.z - obs.z) < 60);
                        if (near) audio.playSfx('Map', this.config.sfx.blockSink);
                    }
                }
            } else {
                s.atExtreme = false;
            }
        }
    }

    pushBodies(obs, delta, bodies) {
        if (!bodies) return;
        for (let b of bodies) {
            if (b.health <= 0) continue;
            if (!checkCircleBoxCollision(b.mesh.position.x, b.mesh.position.z, b.size, obs.x, obs.z, obs.w, obs.d)) continue;

            if (obs.slide.axis === 'x') b.mesh.position.x += delta;
            else b.mesh.position.z += delta;

            if (checkCircleBoxCollision(b.mesh.position.x, b.mesh.position.z, b.size, obs.x, obs.z, obs.w, obs.d)) {
                const cx = Math.max(obs.x, Math.min(b.mesh.position.x, obs.x + obs.w));
                const cz = Math.max(obs.z, Math.min(b.mesh.position.z, obs.z + obs.d));
                const ddx = b.mesh.position.x - cx;
                const ddz = b.mesh.position.z - cz;
                const dist = Math.hypot(ddx, ddz);
                if (dist > 0.001) {
                    b.mesh.position.x = cx + (ddx / dist) * (b.size + 0.1);
                    b.mesh.position.z = cz + (ddz / dist) * (b.size + 0.1);
                } else if (obs.slide.axis === 'x') {
                    const toLeft = b.mesh.position.x - obs.x;
                    const toRight = obs.x + obs.w - b.mesh.position.x;
                    b.mesh.position.x = toLeft < toRight ? obs.x - b.size - 0.1 : obs.x + obs.w + b.size + 0.1;
                } else {
                    const toTop = b.mesh.position.z - obs.z;
                    const toBottom = obs.z + obs.d - b.mesh.position.z;
                    b.mesh.position.z = toTop < toBottom ? obs.z - b.size - 0.1 : obs.z + obs.d + b.size + 0.1;
                }
            }
        }
    }

    spawnJumpPads(count) {
        const innerWalls = this.obstacles.filter(w => !w.isBorder && !w.isCrusher && !w.isDoor);
        for (let i = 0; i < count; i++) {
            for (let attempt = 0; attempt < 60; attempt++) {
                let px, pz;
                if (innerWalls.length === 0) {
                    px = Math.random() * 160 - 80;
                    pz = Math.random() * 160 - 80;
                } else {
                    const wall = innerWalls[Math.floor(Math.random() * innerWalls.length)];
                    const side = Math.floor(Math.random() * 4);
                    if (side === 0) { px = wall.x - 5; pz = wall.z + wall.d/2; }
                    else if (side === 1) { px = wall.x + wall.w + 5; pz = wall.z + wall.d/2; }
                    else if (side === 2) { px = wall.x + wall.w/2; pz = wall.z - 5; }
                    else { px = wall.x + wall.w/2; pz = wall.z + wall.d + 5; }
                }

                px = Math.max(-90, Math.min(90, px));
                pz = Math.max(-90, Math.min(90, pz));

                if (this.isClearForPad(px, pz)) {
                    this.addJumpPad(px, pz);
                    break;
                }
            }
        }
    }

    isClearForPad(x, z) {
        const padSize = 3;
        for (let obs of this.obstacles) {
            let ox = obs.x, oz = obs.z, ow = obs.w, od = obs.d;
            if (obs.slide) {
                const grow = obs.slide.amp + padSize;
                if (obs.slide.axis === 'x') { ox -= grow; ow += grow * 2; }
                else { oz -= grow; od += grow * 2; }
            }
            if (checkCircleBoxCollision(x, z, padSize, ox, oz, ow, od)) return false;
        }
        for (let pad of this.jumpPads) {
            if (Math.hypot(pad.x - x, pad.z - z) < padSize + pad.size + 9) return false;
        }
        return true;
    }

    addJumpPad(x, z) {
        const mesh = new THREE.Mesh(padGeo, padMat);
        mesh.position.set(x, 0.5, z);
        mesh.castShadow = false; // map prop - keep the shadow pass to characters
        this.scene.add(mesh);

        this.jumpPads.push({ x, z, size: 3, mesh });
    }

    addWall(x, z, w, d, isBorder = false, color = 0x4d4d4d, isMaze = false) {
        const mat = new THREE.MeshStandardMaterial({ color });
        const mesh = new THREE.Mesh(wallGeo, mat);
        mesh.scale.set(w, 10, d);
        mesh.position.set(x + w/2, 5, z + d/2);
        mesh.castShadow = false; // walls receive shadows but don't cast them
        mesh.receiveShadow = true;
        this.scene.add(mesh);

        this.obstacles.push({
            x, z, w, d, mesh, isBorder,
            isMaze
        });
    }
}
