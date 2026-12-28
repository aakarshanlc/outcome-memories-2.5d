import * as THREE from 'three';
import { checkCircleBoxCollision, checkCircleCircleCollision } from '../engine/Collision.js';
import { applyKnockback as applyKnockbackImpulse, decayKnockback } from '../engine/Knockback.js';
import { SurvivorVariables } from '../config/SurvivorVariables.js';
import { ColladaLoader } from 'three/addons/loaders/ColladaLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

import sonicModelUrl from '../assets/models/Sonic/Sonic.dae';
import sonicTextureUrl from '../assets/models/Sonic/PLAYER00.png';
import knucklesModelUrl from '../assets/models/Knuckles/Knuckles.dae';
import knucklesTextureUrl from '../assets/models/Knuckles/PLAYER00.png';
import tailsModelUrl from '../assets/models/Tails/Tails.dae';
import tailsTextureUrl from '../assets/models/Tails/PLAYER00.png';
import gasterModelUrl from '../assets/models/Gaster/gaster.glb';

// Reused every tick by ability code paths - never allocate vectors in update().
const _dir = new THREE.Vector3();

// Parsed models are cached here and cloned on reuse so restarts / online clients
// don't re-download and re-parse the same Collada/GLTF files.
const modelCache = new Map();

function loadColladaModel(url, textureUrl) {
    if (modelCache.has(url)) {
        return Promise.resolve(modelCache.get(url).clone(true));
    }
    const textureLoader = new THREE.TextureLoader();
    const loader = new ColladaLoader();
    return new Promise((resolve, reject) => {
        textureLoader.load(textureUrl, (texture) => {
            texture.flipY = false;
            texture.colorSpace = THREE.SRGBColorSpace;
            loader.load(url, (collada) => {
                const model = collada.scene;
                model.traverse((node) => {
                    if (node.isMesh) {
                        node.material = new THREE.MeshStandardMaterial({ map: texture, transparent: true });
                        node.castShadow = true;
                    }
                });
                modelCache.set(url, model);
                resolve(model.clone(true));
            }, undefined, reject);
        }, undefined, reject);
    });
}

// Skinned GLTF models must be cloned with SkeletonUtils: a plain clone shares
// the cached skeleton, whose bones never update in the scene.
const _mbTmp = new THREE.Box3();
function computeModelBounds(root, target = new THREE.Box3()) {
    target.makeEmpty();
    root.updateMatrixWorld(true);
    root.traverse((node) => {
        if (!node.isMesh || !node.geometry) return;
        // Skinned meshes: geometry.boundingBox is the un-posed bind pose, which
        // can be wildly different from what is on screen. Measure the posed mesh.
        if (node.isSkinnedMesh && typeof node.computeBoundingBox === 'function') {
            if (node.skeleton) node.skeleton.update();
            node.computeBoundingBox();
            if (node.boundingBox && !node.boundingBox.isEmpty()) {
                _mbTmp.copy(node.boundingBox).applyMatrix4(node.matrixWorld);
                target.union(_mbTmp);
                return;
            }
        }
        if (!node.geometry.boundingBox) node.geometry.computeBoundingBox();
        if (!node.geometry.boundingBox) return;
        _mbTmp.copy(node.geometry.boundingBox).applyMatrix4(node.matrixWorld);
        target.union(_mbTmp);
    });
    return target;
}

function loadGltfModel(url) {
    const prep = (scene) => {
        const copy = cloneSkinned(scene);
        copy.traverse((node) => {
            if (node.isMesh) {
                node.castShadow = true;
                if (node.isSkinnedMesh) node.frustumCulled = false;
            }
        });
        return copy;
    };
    if (modelCache.has(url)) return Promise.resolve(prep(modelCache.get(url)));
    const loader = new GLTFLoader();
    return new Promise((resolve, reject) => {
        loader.load(url, (gltf) => {
            modelCache.set(url, gltf.scene);
            resolve(prep(gltf.scene));
        }, undefined, reject);
    });
}

export class Player {
    constructor(scene, controls, color, charName = 'Sonic') {
        this.scene = scene;
        this.controls = controls;
        this.characterName = charName;

        this.config = SurvivorVariables[charName] || SurvivorVariables['Sonic'];

        const geo = new THREE.CapsuleGeometry(3, 6, 4, 8);
        const mat = new THREE.MeshStandardMaterial({ color: color });
        this.mesh = new THREE.Mesh(geo, mat);
        this.mesh.position.y = 6;
        this.mesh.castShadow = true;
        scene.add(this.mesh);

        if (charName === 'Sonic' || charName === 'Tails' || charName === 'Knuckles') {
            let modelUrl, textureUrl;
            if (charName === 'Sonic') { modelUrl = sonicModelUrl; textureUrl = sonicTextureUrl; }
            else if (charName === 'Tails') { modelUrl = tailsModelUrl; textureUrl = tailsTextureUrl; }
            else { modelUrl = knucklesModelUrl; textureUrl = knucklesTextureUrl; }

            loadColladaModel(modelUrl, textureUrl)
                .then(model => this.swapMesh(this.setupModel(model)))
                .catch(err => console.error(`Failed to load ${charName} model`, err));
        }
        else if (charName === 'Gaster') {
            loadGltfModel(gasterModelUrl)
                .then(model => this.swapMesh(this.setupModel(model)))
                .catch(err => console.error('Failed to load Gaster model', err));
        }

        this.speed = this.config.speed;
        this.size = this.config.size;

        this.velocity = new THREE.Vector3(0, 0, 0);
        this.acceleration = 0.2;
        this.damping = 0.85;
        // Knockback is a velocity now, so walls and map geometry stop it.
        this.knockbackVel = new THREE.Vector3(0, 0, 0);
        this.knockbackStagger = 0;
        this.hazardSlowFrames = 0;
        this.hazardSlowMult = 1;
        this.noiseCd = 0;

        this.maxHealth = this.config.maxHealth;
        this.health = this.maxHealth;
        this.bleedTimer = 0;
        this.highlightTimer = 0;
        this.invertedControlsTimer = 0;
        this.rootTimer = 0;

        this.ability1Cooldown = 0;
        this.ability2Cooldown = 0;
        this.dashActive = 0;
        this.hitSpeedBoost = 0;

        this.vertVel = 0;
        this.padCooldown = 0;

        this.isBlocking = false;
        this.blockTimer = 0;
        this.punchState = 'idle';
        this.punchTimer = 0;
        this.blockMesh = null;
        this.hitSpeedMult = 1.3;

        this.flyCharges = this.config.abilities?.fly?.maxCharges || 0;
        this.flyCooldown = 0;
        this.flyChargeCooldown = 0;
        this.flyBoostTimer = 0;
        this.carryTarget = null;
        this.isCarried = false;
        this.gunCharging = false;
        this.gunChargeTimer = 0;
        this.gasterTpState = 'idle';
        this.gasterTpTimer = 0;

        this.healState = 'idle';
        this.healTimer = 0;
        this.healTotalGranted = 0;
        this.healTickTimer = 0;
        this.healStreak = 0;
        this.healTarget = null;
        this.escaped = false;
        this.qteActive = false;
        this.qteTimer = 0;
        this.qteGapTimer = 0;
        this.qteZoneStart = 0;
        this.qteCount = 0;
        this.prevAbility1 = false;
        this.prevAbility2 = false;
        // Input buffer: presses land up to half a second before a cooldown
        // ends still fire the moment the ability is ready.
        this.ab1Buf = 0;
        this.ab2Buf = 0;
        this.solFlameState = 'idle';
        this.solFlameDir = { x: 0, z: 1 };
        this.solFlameDist = 0;
        this.solFlameHit = null;
        this.solFlameMesh = null;
        this.sonicWindup = 0;
        this.sonicBoomTimer = 0;
        this.sonicBoomFx = 0;
        this.boomMesh = null;
        this.creamDashTimer = 0;
        this.dashDamageReduction = 0;
        this.dashDir = { x: 0, z: 1 };
        this.endlagTimer = 0;
        this.endlagStrength = 0;
        this.emissiveState = null;
        this.cheeseBob = 0;
        this.cheeseMesh = null;
        this.cheeseHealRing = null;
        this.fireBoostFrames = 0;
        this.fireBoostMult = 1;

        if (charName === 'Cream') {
            const heal = this.config.abilities.heal;
            this.cheeseSize = heal.cheeseSize;
            this.cheeseMesh = new THREE.Mesh(
                new THREE.SphereGeometry(heal.cheeseSize, 16, 12),
                new THREE.MeshStandardMaterial({ color: 0x8fd6ff })
            );
            this.cheeseMesh.castShadow = true;
            this.cheeseMesh.position.set(this.mesh.position.x + 4, 4, this.mesh.position.z + 4);
            scene.add(this.cheeseMesh);

            this.cheeseHealRing = new THREE.Mesh(
                new THREE.TorusGeometry(heal.healRadius, 0.35, 8, 48),
                new THREE.MeshBasicMaterial({ color: 0x33ff66, transparent: true, opacity: 0.5 })
            );
            this.cheeseHealRing.rotation.x = Math.PI / 2;
            this.cheeseHealRing.visible = false;
            scene.add(this.cheeseHealRing);
        }

        if (charName === 'Knuckles') {
            const ringGeo = new THREE.TorusGeometry(this.size + 4, 0.5, 8, 24);
            const ringMat = new THREE.MeshBasicMaterial({ color: 0x00ffff, transparent: true, opacity: 0.7 });
            this.blockMesh = new THREE.Mesh(ringGeo, ringMat);
            this.blockMesh.rotation.x = Math.PI / 2;
            this.blockMesh.visible = false;
            this.mesh.add(this.blockMesh);
        }

        if (charName === 'Sonic') {
            // Sonic Boom shockwave ring: hidden until the ability fires.
            this.boomMesh = new THREE.Mesh(
                new THREE.RingGeometry(0.92, 1, 40),
                new THREE.MeshBasicMaterial({
                    color: 0x4da3ff,
                    transparent: true,
                    opacity: 0.7,
                    side: THREE.DoubleSide,
                    depthWrite: false
                })
            );
            this.boomMesh.rotation.x = -Math.PI / 2;
            this.boomMesh.visible = false;
            scene.add(this.boomMesh);
        }

        if (charName === 'Blaze') {
            // Sol Flame front: a single flame orb that streams outward.
            this.solFlameMesh = new THREE.Mesh(
                new THREE.SphereGeometry(1, 12, 10),
                new THREE.MeshBasicMaterial({
                    color: this.config.abilities.SolFlame.color,
                    transparent: true,
                    opacity: 0.8,
                    depthWrite: false
                })
            );
            this.solFlameMesh.visible = false;
            scene.add(this.solFlameMesh);
        }
    }

    setupModel(model) {
        // Outer group = what swapMesh moves to the entity position. The scale
        // and centering offset live on an inner group, so swapMesh can never
        // wipe them (it used to, which broke the centering).
        const root = new THREE.Group();
        const yawGroup = new THREE.Group();
        const modelGroup = new THREE.Group();
        modelGroup.rotation.y = Math.PI / 2;
        modelGroup.add(model);
        yawGroup.add(modelGroup);
        root.add(yawGroup);

        const box = computeModelBounds(yawGroup);
        if (box.isEmpty()) return root;

        const size = box.getSize(new THREE.Vector3());
        const targetHeight = 8;
        const scale = size.y > 0 ? targetHeight / size.y : 1;
        yawGroup.scale.setScalar(scale);

        // Centre left/right and front/back, and stand the feet on the floor.
        // The entity origin sits 6 units above the floor (mesh.position.y = 6).
        const center = box.getCenter(new THREE.Vector3());
        yawGroup.position.set(-center.x * scale, -6 - box.min.y * scale, -center.z * scale);

        return root;
    }

    swapMesh(finalMesh) {
        const spawnX = this.mesh.position.x;
        const spawnZ = this.mesh.position.z;
        const spawnRot = this.mesh.rotation.y;

        this.scene.remove(this.mesh);
        this.mesh = finalMesh;
        this.mesh.position.set(spawnX, 6, spawnZ);
        this.mesh.rotation.y = spawnRot;
        this.scene.add(this.mesh);
        this.emissiveState = null;

        if (this.blockMesh) this.mesh.add(this.blockMesh);
    }

    takeDamage(amount, attacker) {
        if (this.gameManager && this.gameManager.dev && this.gameManager.dev.godMode) return;
        if (this.gameManager && this.gameManager.matchPhase === 'PREP') return;
        if (this.health <= 0 || this.escaped) return;
        if (amount <= 0) return;

        // A hit resets the ring charge of the survivor caught inside it.
        if (attacker && attacker.isKiller && this.gameManager && this.gameManager.onSurvivorHit) {
            this.gameManager.onSurvivorHit(this);
        }

        // Blaze's Sol Flame channel is cancelled when she takes a direct hit.
        if (this.characterName === 'Blaze' && this.solFlameState === 'active' && attacker) {
            this.endSolFlame();
        }

        // Knuckles' parry only answers direct killer hits inside melee range.
        // Bleed / environment damage passes straight through, and a hit from
        // outside the guard's reach lands normally instead of being absorbed.
        if (this.isBlocking && attacker && attacker.isKiller) {
            const dx = attacker.mesh.position.x - this.mesh.position.x;
            const dz = attacker.mesh.position.z - this.mesh.position.z;
            const range = (this.config.abilities.parry.parryRange || 40) + attacker.size;
            if (dx * dx + dz * dz <= range * range) {
                this.triggerBlockSuccess(attacker);
                return;
            }
        }

        if (this.dashDamageReduction > 0) amount = Math.ceil(amount * (1 - this.dashDamageReduction));
        this.health -= amount;
        this.highlightTimer = 10;
        if (this.gasterTpState === 'windup') { this.gasterTpState = 'idle'; this.gasterTpTimer = 0; }
        if (this.health <= 0) {
            this.health = 0;
            this.mesh.visible = false;
            this.isCarried = false;
            this.carryTarget = null;
            if (this.cheeseMesh) this.cheeseMesh.visible = false;
            if (this.cheeseHealRing) this.cheeseHealRing.visible = false;
            if (this.boomMesh) this.boomMesh.visible = false;
            if (this.solFlameState === 'active') this.endSolFlame();
            if (this.healState !== 'idle') this.endHeal();
        }
    }

    findHealTarget(players) {
        let best = null, bestDist = Infinity;
        if (players) {
            for (const p of players) {
                if (p === this || p.health <= 0 || p.escaped) continue;
                const dx = p.mesh.position.x - this.mesh.position.x;
                const dz = p.mesh.position.z - this.mesh.position.z;
                const d = dx * dx + dz * dz;
                if (d < bestDist) { bestDist = d; best = p; }
            }
        }
        return best || this;
    }

    applyEndlag(cfg) {
        if (!cfg) return;
        this.endlagTimer = cfg.endlag || 0;
        this.endlagStrength = cfg.endlagStrength || 0;
    }

    endHeal() {
        this.healState = 'idle';
        this.qteActive = false;
        this.healTarget = null;
        if (this.cheeseHealRing) this.cheeseHealRing.visible = false;
        if (this.gameManager) this.gameManager.ui.hideQte();
    }

    onCheeseHit(damage) {
        if (this.healState === 'idle') return;
        const heal = this.config.abilities.heal;
        this.ability1Cooldown = Math.max(this.ability1Cooldown, heal.cooldown + heal.hitPenalty);
        if (damage > heal.dmgCancelThreshold) this.endHeal();
    }

    destroy() {
        if (this.cheeseMesh) this.scene.remove(this.cheeseMesh);
        if (this.cheeseHealRing) this.scene.remove(this.cheeseHealRing);
        if (this.boomMesh) this.scene.remove(this.boomMesh);
        if (this.solFlameMesh) this.scene.remove(this.solFlameMesh);
        if (this.gameManager) this.gameManager.ui.hideQte();
    }

    triggerBlockSuccess(killer) {
        this.isBlocking = false;
        this.blockTimer = 0;
        if (this.blockMesh) this.blockMesh.visible = false;
        this.ability1Cooldown = this.config.abilities.parry.cooldown;
        this.hitSpeedBoost = this.config.abilities.parry.speedBoostDuration;
        this.hitSpeedMult = this.config.abilities.parry.speedBoostMult || 1.35;
        killer.stun(this.config.abilities.parry.stunDuration);
        this.health = Math.min(this.health + 10, this.maxHealth);
    }

    performBlink(distance, obstacles) {
        let dx, dz;
        if (this.velocity.lengthSq() > 0.01) {
            const v = this.velocity.clone().normalize();
            dx = v.x; dz = v.z;
        } else {
            dx = Math.sin(this.mesh.rotation.y);
            dz = Math.cos(this.mesh.rotation.y);
        }

        for (let d = distance; d > 0; d -= 2) {
            const tx = Math.max(-90, Math.min(90, this.mesh.position.x + dx * d));
            const tz = Math.max(-90, Math.min(90, this.mesh.position.z + dz * d));
            if (!this.posBlockedAt(tx, tz, obstacles)) {
                this.mesh.position.x = tx;
                this.mesh.position.z = tz;
                return true;
            }
        }
        return false;
    }

    posBlockedAt(x, z, obstacles) {
        for (let obs of obstacles) {
            if (checkCircleBoxCollision(x, z, this.size, obs.x, obs.z, obs.w, obs.d)) return true;
        }
        return false;
    }

    setEmissive(colorHex) {
        const applyEmissive = (node) => {
            if (node.isMesh && node.material) {
                if (Array.isArray(node.material)) {
                    node.material.forEach(m => { if (m.emissive) m.emissive.setHex(colorHex); });
                } else {
                    if (node.material.emissive) node.material.emissive.setHex(colorHex);
                }
            }
        };
        if (this.mesh.isMesh) {
            applyEmissive(this.mesh);
        } else {
            this.mesh.traverse(applyEmissive);
        }
    }

    applyKnockback(dx, dz, force) {
        const resist = this.config.move?.knockbackResist || 0;
        applyKnockbackImpulse(this, dx, dz, force, resist);
    }

    startSolFlame(sf, gameManager, dx, dz) {
        this.solFlameState = 'active';
        this.solFlameDist = 0;
        this.solFlameHit = new Set();
        let ddx, ddz;
        if (dx !== 0 || dz !== 0) {
            const l = Math.hypot(dx, dz);
            ddx = dx / l; ddz = dz / l;
        } else {
            ddx = this.velocity.x; ddz = this.velocity.z;
            const l = Math.hypot(ddx, ddz);
            if (l > 0.01) { ddx /= l; ddz /= l; }
            else { ddx = Math.sin(this.mesh.rotation.y); ddz = Math.cos(this.mesh.rotation.y); }
        }
        this.solFlameDir = { x: ddx, z: ddz };
        this.ability2Cooldown = sf.cooldown;
        this.velocity.set(0, 0, 0);
        if (gameManager) {
            gameManager.audio.playSfx('Blaze', sf.sfx);
            gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 45);
        }
    }

    endSolFlame() {
        this.solFlameState = 'idle';
        this.solFlameDist = 0;
        this.solFlameHit = null;
        if (this.solFlameMesh) this.solFlameMesh.visible = false;
    }

    // Guest-side visual driven by snapshot data (null hides the flame).
    setSolFlameVisual(x, z, dx, dz, dist, radius) {
        if (!this.solFlameMesh) return;
        if (x === null || x === undefined) { this.solFlameMesh.visible = false; return; }
        const frontDist = this.size + (dist || 0);
        this.solFlameMesh.visible = true;
        this.solFlameMesh.position.set(x + dx * frontDist, 6, z + dz * frontDist);
        this.solFlameMesh.rotation.y = Math.atan2(dx, dz);
        this.solFlameMesh.scale.set(radius * 0.8, radius * 0.65, radius * 1.15);
    }

    resolveWallStuck(obstacles) {
        for (let obs of obstacles) {
            const wallTopY = obs.mesh.position.y + 5;
            const playerBaseY = this.mesh.position.y - 6;
            if (playerBaseY < wallTopY - 0.2) {
                if (checkCircleBoxCollision(this.mesh.position.x, this.mesh.position.z, this.size, obs.x, obs.z, obs.w, obs.d)) {
                    let closestX = Math.max(obs.x, Math.min(this.mesh.position.x, obs.x + obs.w));
                    let closestZ = Math.max(obs.z, Math.min(this.mesh.position.z, obs.z + obs.d));

                    let dx = this.mesh.position.x - closestX;
                    let dz = this.mesh.position.z - closestZ;
                    let dist = Math.hypot(dx, dz);

                    if (dist > 0) {
                        this.mesh.position.x = closestX + (dx / dist) * (this.size + 0.1);
                        this.mesh.position.z = closestZ + (dz / dist) * (this.size + 0.1);
                    } else {
                        this.mesh.position.z = obs.z - this.size - 0.1;
                    }
                    this.velocity.set(0, 0, 0);
                }
            }
        }
    }

    update(obstacles, killers, gameManager, players) {
        if (this.health <= 0) return;

        if (this.bleedTimer > 0) {
            this.bleedTimer--;
            if (this.bleedTimer % 60 === 0) this.takeDamage(2, null);
        }
        if (this.highlightTimer > 0) this.highlightTimer--;

        // Edge detection once per tick, shared by every character's abilities.
        const fresh1 = this.controls.ability1 && !this.prevAbility1;
        const fresh2 = this.controls.ability2 && !this.prevAbility2;
        if (fresh1) this.ab1Buf = 30;
        else if (this.ab1Buf > 0) this.ab1Buf--;
        if (fresh2) this.ab2Buf = 30;
        else if (this.ab2Buf > 0) this.ab2Buf--;
        this.prevAbility1 = this.controls.ability1;
        this.prevAbility2 = this.controls.ability2;
        // Buffered edge: a press made up to 0.5s before the cooldown ends still
        // counts. Every fire site is cooldown-gated, so the buffer can never
        // double-fire; holding a key still never auto-repeats (the buffer only
        // lives 30 ticks after the press).
        const a1Edge = fresh1 || this.ab1Buf > 0;
        const a2Edge = fresh2 || this.ab2Buf > 0;

        let up = this.controls.up;
        let down = this.controls.down;
        let left = this.controls.left;
        let right = this.controls.right;

        if (this.invertedControlsTimer > 0) {
            this.invertedControlsTimer--;
            up = this.controls.down;
            down = this.controls.up;
            left = this.controls.right;
            right = this.controls.left;
        }

        let want = 0x000000;
        if (this.highlightTimer > 0) want = 0xff0000;
        else if (this.sonicBoomTimer > 0) want = 0x2288ff;
        else if (this.creamDashTimer > 0) want = 0x00aaff;
        else if (this.characterName === 'Gaster' && this.gasterTpState === 'windup') want = 0xaa00ff;
        else if (this.invertedControlsTimer > 0) want = 0xff00ff;
        else if (this.rootTimer > 0) want = 0x8899bb;
        if (want !== this.emissiveState) {
            this.setEmissive(want);
            this.emissiveState = want;
        }

        let dx = 0, dz = 0;
        if (up) dz -= 1;
        if (down) dz += 1;
        if (left) dx -= 1;
        if (right) dx += 1;
        if (dx !== 0 && dz !== 0) { dx *= 0.707; dz *= 0.707; }

        // Rooted (Starved's snare): planted in place until the timer expires.
        if (this.rootTimer > 0) {
            this.rootTimer--;
            dx = 0;
            dz = 0;
        }

        // Staggered by a knockback: the launch owns your movement for a moment.
        if (this.knockbackStagger > 0) {
            this.knockbackStagger--;
            dx = 0;
            dz = 0;
            this.velocity.x *= 0.8;
            this.velocity.z *= 0.8;
        }

        // Blaze's Sol Flame roots her while the flame wave is streaming.
        if (this.solFlameState === 'active') {
            dx = 0;
            dz = 0;
            this.velocity.x *= 0.7;
            this.velocity.z *= 0.7;
        }

        let currentSpeed = this.speed;
        if (this.dashActive > 0) { currentSpeed *= this.dashMultiplier || 2.0; this.dashActive--; }
        if (this.hitSpeedBoost > 0) {
            currentSpeed *= this.hitSpeedMult;
            this.hitSpeedBoost--;
            // Parry sets a stronger multiplier; drop it when the boost ends so
            // it never leaks into later m1 / lunge speed boosts.
            if (this.hitSpeedBoost === 0) this.hitSpeedMult = 1.3;
        }
        if (this.endlagTimer > 0) { currentSpeed *= (1 - this.endlagStrength); this.endlagTimer--; }
        if (this.fireBoostFrames > 0) { currentSpeed *= this.fireBoostMult; this.fireBoostFrames--; }
        if (this.hazardSlowFrames > 0) {
            currentSpeed *= this.hazardSlowMult;
            this.hazardSlowFrames--;
            this.noiseCd--;
            if (this.noiseCd <= 0 && gameManager.emitNoise) {
                this.noiseCd = 60;
                gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 32);
            }
        }

        if (this.ability1Cooldown > 0) this.ability1Cooldown--;
        if (this.ability2Cooldown > 0) this.ability2Cooldown--;
        if (this.padCooldown > 0) this.padCooldown--;
        if (this.flyBoostTimer > 0) this.flyBoostTimer--;
        if (this.flyChargeCooldown > 0) this.flyChargeCooldown--;

        if (this.characterName === 'Sonic') {
            // Dash: triggered on key press (was re-triggering while the key was
            // held down the moment the cooldown expired).
            if (this.sonicWindup > 0) {
                this.sonicWindup--;
                if (this.sonicWindup <= 0) {
                    this.dashActive = this.config.abilities.dash.duration;
                    this.dashMultiplier = this.config.abilities.dash.multiplier;
                    this.ability1Cooldown = this.config.abilities.dash.cooldown;
                    this.applyEndlag(this.config.abilities.dash);
                    gameManager.audio.playSfx('Sonic', this.config.abilities.dash.sfx);
                    gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 40);
                }
            } else if (a1Edge && this.ability1Cooldown <= 0) {
                this.sonicWindup = this.config.abilities.dash.windup;
            }

            // Sonic Boom (Ab2): short windup, then a shockwave that knocks
            // the killer back and slows them.
            if (this.sonicBoomTimer > 0) {
                this.sonicBoomTimer--;
                if (this.sonicBoomTimer <= 0) {
                    const boom = this.config.abilities.boom;
                    const bx = this.mesh.position.x;
                    const bz = this.mesh.position.z;
                    for (const k of killers) {
                        const kdx = k.mesh.position.x - bx;
                        const kdz = k.mesh.position.z - bz;
                        const reach = boom.radius + k.size;
                        if (kdx * kdx + kdz * kdz > reach * reach) continue;
                        k.applyKnockback(kdx, kdz, boom.knockback);
                        k.slowFrames = Math.max(k.slowFrames || 0, boom.slowDuration);
                        k.slowMult = boom.slowMult;
                    }
                    this.sonicBoomFx = 18;
                    if (this.boomMesh) {
                        this.boomMesh.visible = true;
                        this.boomMesh.position.set(bx, 6.2, bz);
                        this.boomMesh.scale.setScalar(1);
                        this.boomMesh.material.opacity = 0.7;
                    }
                    gameManager.audio.playSfx('Sonic', boom.sfx);
                    gameManager.emitNoise && gameManager.emitNoise(bx, bz, 45);
                }
            }
            if (a2Edge && this.ability2Cooldown <= 0 && this.sonicBoomTimer <= 0) {
                this.sonicBoomTimer = this.config.abilities.boom.windup;
                this.ability2Cooldown = this.config.abilities.boom.cooldown;
            }
        }
        else if (this.characterName === 'Knuckles') {
            if (this.isBlocking) {
                this.blockTimer--;
                if (this.blockTimer <= 0) { this.isBlocking = false; if (this.blockMesh) this.blockMesh.visible = false; }
            }
            if (a1Edge && this.ability1Cooldown <= 0 && !this.isBlocking) {
                this.isBlocking = true;
                this.blockTimer = this.config.abilities.parry.duration;
                this.ability1Cooldown = this.config.abilities.parry.cooldown;
                this.applyEndlag(this.config.abilities.parry);
                if (this.blockMesh) this.blockMesh.visible = true;
                gameManager.audio.playSfx('Knuckles', this.config.abilities.parry.sfx);
            }
            if (a2Edge && this.ability2Cooldown <= 0 && this.punchState === 'idle') {
                this.punchState = 'windup';
                this.punchTimer = this.config.abilities.punch.windupDuration;
                this.ability2Cooldown = this.config.abilities.punch.cooldown;
                gameManager.audio.playSfx('Knuckles', this.config.abilities.punch.sfx);
                gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 48);
            }
            if (this.punchState === 'windup') {
                currentSpeed *= 0.5;
                this.punchTimer--;
                if (this.punchTimer <= 0) {
                    this.punchState = 'punching';
                    this.punchTimer = this.config.abilities.punch.activeDuration;
                    // Lock the punch direction and spawn ONE hitbox for the
                    // whole active window (was spawning one every tick).
                    _dir.set(dx, 0, dz);
                    if (_dir.lengthSq() === 0) _dir.set(Math.sin(this.mesh.rotation.y), 0, Math.cos(this.mesh.rotation.y));
                    else _dir.normalize();
                    const hw = this.config.abilities.punch.hitboxWidth || 15;
                    const hd = this.config.abilities.punch.hitboxDepth || 15;
                    gameManager.spawnHitbox(
                        this.mesh.position.x + _dir.x * 8,
                        this.mesh.position.z + _dir.z * 8,
                        0, this.config.abilities.punch.activeDuration, this, 'knuckles_punch', 0, null, 'box', hw, hd);
                }
            }
            if (this.punchState === 'punching') {
                currentSpeed *= this.config.abilities.punch.multiplier;
                this.punchTimer--;
                if (this.punchTimer <= 0) this.punchState = 'idle';
            }
        }
        else if (this.characterName === 'Tails') {
            // Hold to charge, release to fire. Starting a charge needs a fresh
            // press, so holding the key never auto-fires another shot.
            if (this.controls.ability1 && this.ability1Cooldown <= 0) {
                if (!this.gunCharging) {
                    if (a1Edge) {
                        this.gunCharging = true;
                        this.gunChargeTimer = 0;
                    }
                }
                if (this.gunCharging) {
                    if (this.gunChargeTimer < this.config.abilities.gun.maxCharge) this.gunChargeTimer++;
                    currentSpeed *= 0.5;
                }
            } else if (this.gunCharging) {
                const chargeRatio = Math.min(this.gunChargeTimer / this.config.abilities.gun.maxCharge, 1);
                const finalStun = this.config.abilities.gun.stunDuration + (chargeRatio * (this.config.abilities.gun.bonusStun ?? 120));
                _dir.set(dx, 0, dz);
                if (_dir.lengthSq() === 0) _dir.set(Math.sin(this.mesh.rotation.y), 0, Math.cos(this.mesh.rotation.y));
                else _dir.normalize();
                gameManager.spawnProjectile(this.mesh.position.x, this.mesh.position.z, _dir.x, _dir.z, this, finalStun, this.config.abilities.gun.projectileSpeed);
                gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 45);
                this.ability1Cooldown = this.config.abilities.gun.cooldown;
                this.gunCharging = false;
                // Endlag applies once, on release (was re-applied every charge tick).
                this.applyEndlag(this.config.abilities.gun);
                gameManager.audio.playSfx('Tails', this.config.abilities.gun.sfx);
            }

            if (a2Edge && this.flyCharges > 0 && this.flyCooldown <= 0 && this.flyChargeCooldown <= 0) {
                this.flyCharges--;
                this.flyChargeCooldown = this.config.abilities.fly.chargeCooldown;
                this.vertVel = this.config.abilities.fly.boost;
                this.flyBoostTimer = this.config.abilities.fly.duration;

                if (this.flyCharges === 0) {
                    this.flyCooldown = this.config.abilities.fly.cooldown;
                }

                if (players) {
                    for (let p of players) {
                        if (p !== this && p.health > 0 && !p.isCarried && p.mesh.position.y <= 6.1) {
                            const dx2 = p.mesh.position.x - this.mesh.position.x;
                            const dz2 = p.mesh.position.z - this.mesh.position.z;
                            if (dx2 * dx2 + dz2 * dz2 < (this.size + p.size) * (this.size + p.size)) {
                                this.carryTarget = p;
                                p.isCarried = true;
                                break;
                            }
                        }
                    }
                }
                gameManager.audio.playSfx('Tails', this.config.abilities.fly.sfx);
                gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 35);
            }

            if (this.flyCooldown > 0) {
                this.flyCooldown--;
                if (this.flyCooldown === 0) this.flyCharges = this.config.abilities.fly.maxCharges;
            }

            if (this.flyBoostTimer > 0) {
                currentSpeed *= this.config.abilities.fly.multiplier;
            }

            if (this.carryTarget && this.carryTarget.health > 0 && !this.carryTarget.escaped) {
                this.carryTarget.mesh.position.x = this.mesh.position.x;
                this.carryTarget.mesh.position.z = this.mesh.position.z;
                this.carryTarget.mesh.position.y = this.mesh.position.y;
                this.carryTarget.velocity.copy(this.velocity);
                this.carryTarget.vertVel = this.vertVel;

                if (this.mesh.position.y <= 6.1 && this.vertVel <= 0) {
                    this.carryTarget.isCarried = false;
                    this.carryTarget = null;
                }
            } else {
                if (this.carryTarget) this.carryTarget.isCarried = false;
                this.carryTarget = null;
            }
        }

        else if (this.characterName === 'Gaster') {
            const blink = this.config.abilities.blink;
            if (this.gasterTpState === 'windup') {
                this.gasterTpTimer--;
                if (this.gasterTpTimer <= 0) {
                    if (this.performBlink(blink.distance, obstacles)) {
                        this.ability1Cooldown = blink.cooldown;
                        gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 42);
                    }
                    this.gasterTpState = 'idle';
                }
            } else if (a1Edge && this.ability1Cooldown <= 0) {
                this.gasterTpState = 'windup';
                this.gasterTpTimer = blink.windup;
            }
        }

        else if (this.characterName === 'Cream') {
            const heal = this.config.abilities.heal;

            const dash = this.config.abilities.dash;
            if (this.creamDashTimer > 0) {
                this.creamDashTimer--;
                // The damage reduction lasts only while the dash is active.
                if (this.creamDashTimer <= 0) this.dashDamageReduction = 0;

                dx = this.dashDir.x;
                dz = this.dashDir.z;
                const dl = Math.hypot(dx, dz);
                if (dl > 1) { dx /= dl; dz /= dl; }
                for (const k of killers) {
                    if (checkCircleCircleCollision(this.mesh.position.x, this.mesh.position.z, this.size, k.mesh.position.x, k.mesh.position.z, k.size)) {
                        let kbx = this.velocity.x, kbz = this.velocity.z;
                        const kbl = Math.hypot(kbx, kbz);
                        if (kbl > 0.01) { kbx /= kbl; kbz /= kbl; }
                        else { kbx = Math.sin(this.mesh.rotation.y); kbz = Math.cos(this.mesh.rotation.y); }
                        k.applyKnockback && k.applyKnockback(kbx, kbz, dash.knockback);
                        this.dashActive = 0;
                        this.creamDashTimer = 0;
                        this.dashDamageReduction = 0;
                        break;
                    }
                }
            }
            if (a2Edge && this.ability2Cooldown <= 0 && this.creamDashTimer <= 0) {
                this.dashActive = dash.duration;
                this.dashMultiplier = 2.0;
                this.creamDashTimer = dash.duration;
                this.dashDamageReduction = dash.dmgReduction;
                this.ability2Cooldown = dash.cooldown;
                let ddx = this.velocity.x, ddz = this.velocity.z;
                const ddl = Math.hypot(ddx, ddz);
                if (ddl > 0.01) { ddx /= ddl; ddz /= ddl; }
                else { ddx = Math.sin(this.mesh.rotation.y); ddz = Math.cos(this.mesh.rotation.y); }
                this.dashDir = { x: ddx, z: ddz };
                this.applyEndlag(dash);
                gameManager.audio.playSfx('Cream', 'dash');
                gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 42);
            }

            if (this.healState === 'idle') {
                if (a1Edge && this.ability1Cooldown <= 0) {
                    this.healTarget = this.findHealTarget(players);
                    this.healState = 'active';
                    this.healTotalGranted = heal.baseDuration;
                    this.healTimer = heal.baseDuration;
                    this.healTickTimer = heal.tickInterval;
                    this.healStreak = 0;
                    this.qteActive = false;
                    this.qteGapTimer = heal.qteGap;
                    this.qteCount = 0;
                    this.ability1Cooldown = heal.cooldown;
                    this.applyEndlag(heal);
                    gameManager.audio.playSfx('Cream', 'heal');
                    gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 25);
                }
            } else {
                this.healTimer--;
                if (this.healTimer <= 0) {
                    this.endHeal();
                } else {
                    if (this.healTarget.health <= 0 || this.healTarget.escaped) this.healTarget = this.findHealTarget(players);
                    const tx = this.healTarget.mesh.position.x;
                    const tz = this.healTarget.mesh.position.z;
                    const arrived = Math.hypot(tx - this.cheeseMesh.position.x, tz - this.cheeseMesh.position.z) < 3;

                    if (arrived) {
                        this.cheeseHealRing.visible = true;
                        this.healTickTimer--;
                        if (this.healTickTimer <= 0) {
                            this.healTickTimer = heal.tickInterval;
                            const amount = this.healStreak >= 2 ? heal.comboHealPerTick : heal.healPerTick;
                            for (const p of players) {
                                if (p.health <= 0 || p.escaped) continue;
                                const d = Math.hypot(p.mesh.position.x - this.cheeseMesh.position.x, p.mesh.position.z - this.cheeseMesh.position.z);
                                if (d < heal.healRadius) p.health = Math.min(p.maxHealth, p.health + amount);
                            }
                        }
                    } else {
                        this.cheeseHealRing.visible = false;
                    }

                    if (this.qteActive) {
                        this.qteTimer--;
                        const progress = 1 - this.qteTimer / heal.qteWindow;
                        gameManager.ui.showQte(progress, this.qteZoneStart, heal.qteZoneWidth, this.healStreak >= 2);
                        let qteResult = null;
                        // QTE reacts to a FRESH press only: a buffered press
                        // from before the window opened must not auto-evaluate.
                        if (fresh1) {
                            qteResult = progress >= this.qteZoneStart && progress <= this.qteZoneStart + heal.qteZoneWidth;
                        } else if (this.qteTimer <= 0) {
                            qteResult = false;
                        }
                        if (qteResult !== null) {
                            this.qteActive = false;
                            this.qteGapTimer = heal.qteGap;
                            this.qteCount++;
                            if (qteResult) {
                                this.healStreak++;
                                if (this.healTotalGranted < heal.maxDuration) {
                                    const grant = Math.min(heal.qteBonus, heal.maxDuration - this.healTotalGranted);
                                    this.healTotalGranted += grant;
                                    this.healTimer += grant;
                                }
                            } else {
                                this.healStreak = 0;
                            }
                        }
                    } else {
                        this.qteGapTimer--;
                        if (this.qteGapTimer <= 0 && this.qteCount < heal.maxQtes) {
                            this.qteActive = true;
                            this.qteTimer = heal.qteWindow;
                            this.qteZoneStart = 0.08 + Math.random() * (0.84 - heal.qteZoneWidth);
                        }
                    }
                }
            }

            const follow = this.healState !== 'idle' ? this.healTarget : this;
            const fx = follow.mesh.position.x + (follow === this ? Math.sin(this.mesh.rotation.y) * heal.cheeseFollowOffset : 0);
            const fz = follow.mesh.position.z + (follow === this ? Math.cos(this.mesh.rotation.y) * heal.cheeseFollowOffset : 0);
            const cdx = fx - this.cheeseMesh.position.x;
            const cdz = fz - this.cheeseMesh.position.z;
            const cd = Math.hypot(cdx, cdz);
            if (cd > heal.cheeseCatchupDist) {
                this.cheeseMesh.position.x = fx;
                this.cheeseMesh.position.z = fz;
            } else if (cd > 0.4) {
                const step = Math.min(heal.cheeseSpeed, cd);
                this.cheeseMesh.position.x += (cdx / cd) * step;
                this.cheeseMesh.position.z += (cdz / cd) * step;
            }
            this.cheeseBob += 0.08;
            this.cheeseMesh.position.y = 4.5 + Math.sin(this.cheeseBob) * 0.7;
            if (this.cheeseHealRing.visible) {
                this.cheeseHealRing.position.x = this.cheeseMesh.position.x;
                this.cheeseHealRing.position.z = this.cheeseMesh.position.z;
            }
        }

        else if (this.characterName === 'Blaze') {
            const fw = this.config.abilities.Firewall;
            const sf = this.config.abilities.SolFlame;

            if (a1Edge && this.ability1Cooldown <= 0 && gameManager.canPlaceFireWall()) {
                this.ability1Cooldown = fw.cooldown;
                const placeDist = this.size + fw.hitboxDepth / 2 + 2;
                gameManager.spawnFireWall(
                    this,
                    this.mesh.position.x + Math.sin(this.mesh.rotation.y) * placeDist,
                    this.mesh.position.z + Math.cos(this.mesh.rotation.y) * placeDist
                );
                gameManager.audio.playSfx('Blaze', 'firewall');
                gameManager.emitNoise && gameManager.emitNoise(this.mesh.position.x, this.mesh.position.z, 40);
            }

            // Sol Flame (AB2): channeled flame wave. Blaze is rooted while the
            // hitbox streams outward at a constant speed; taking a hit cancels it.
            if (this.solFlameState === 'active') {
                this.solFlameDist += sf.speed;
                const frontX = this.mesh.position.x + this.solFlameDir.x * (this.size + this.solFlameDist);
                const frontZ = this.mesh.position.z + this.solFlameDir.z * (this.size + this.solFlameDist);
                for (const k of killers) {
                    if (this.solFlameHit.has(k)) continue;
                    const kdx = k.mesh.position.x - frontX;
                    const kdz = k.mesh.position.z - frontZ;
                    const reach = sf.hitRadius + k.size;
                    if (kdx * kdx + kdz * kdz > reach * reach) continue;
                    this.solFlameHit.add(k);
                    if (k.applyKnockback) k.applyKnockback(this.solFlameDir.x, this.solFlameDir.z, sf.knockback);
                    k.slowFrames = Math.max(k.slowFrames || 0, sf.slowDuration);
                    k.slowMult = sf.slowMult;
                }
                if (this.solFlameDist >= sf.range) this.endSolFlame();
            } else if (a2Edge && this.ability2Cooldown <= 0) {
                this.startSolFlame(sf, gameManager, dx, dz);
            }
        }

        // Sol Flame front visual: follows the moving hitbox while active.
        if (this.solFlameMesh) {
            if (this.solFlameState === 'active') {
                const sfv = this.config.abilities.SolFlame;
                const frontDist = this.size + this.solFlameDist;
                const fx = this.mesh.position.x + this.solFlameDir.x * frontDist;
                const fz = this.mesh.position.z + this.solFlameDir.z * frontDist;
                this.solFlameMesh.visible = true;
                this.solFlameMesh.position.set(fx, 6, fz);
                this.solFlameMesh.rotation.y = Math.atan2(this.solFlameDir.x, this.solFlameDir.z);
                const t = 1 - this.solFlameDist / Math.max(1, sfv.range);
                const sc = 0.7 + t * 0.45;
                this.solFlameMesh.scale.set(sfv.hitRadius * 0.8 * sc, sfv.hitRadius * 0.65 * sc, sfv.hitRadius * 1.15 * sc);
                this.solFlameMesh.material.opacity = 0.65 + 0.2 * Math.sin(this.solFlameDist * 1.4);
            }
        }

        // Sonic Boom shockwave ring: expands and fades over 18 ticks.
        if (this.sonicBoomFx > 0) {
            this.sonicBoomFx--;
            if (this.boomMesh) {
                if (this.sonicBoomFx <= 0) {
                    this.boomMesh.visible = false;
                } else {
                    const t = 1 - this.sonicBoomFx / 18;
                    this.boomMesh.scale.setScalar(1 + t * (this.config.abilities.boom.radius - 1));
                    this.boomMesh.material.opacity = 0.7 * (1 - t);
                }
            }
        }

        if (gameManager.mapManager && gameManager.mapManager.jumpPads) {
            for (let pad of gameManager.mapManager.jumpPads) {
                let dist = Math.hypot(this.mesh.position.x - pad.x, this.mesh.position.z - pad.z);
                if (dist < this.size + pad.size) {
                    if (this.padCooldown <= 0 && this.mesh.position.y <= 6.1) {
                        this.vertVel = gameManager.mapManager.config.padBoost;
                        this.padCooldown = gameManager.mapManager.config.padCooldown;
                        gameManager.audio.playSfx('Map', 'jump_pad');
                    }
                }
            }
        }

        // Per-character acceleration / braking curve. Holding a direction ramps
        // toward top speed; releasing brakes smoothly instead of stopping dead.
        const move = this.config.move || {};
        const accel = (this.dashActive > 0 || this.creamDashTimer > 0) ? 0.55 : (move.accel ?? 0.22);
        const decel = move.decel ?? 0.18;
        const turn = move.turn ?? 0.35;
        const moving = (dx !== 0 || dz !== 0);
        const targetVx = dx * currentSpeed;
        const targetVz = dz * currentSpeed;

        if (moving) {
            this.velocity.x += (targetVx - this.velocity.x) * accel;
            this.velocity.z += (targetVz - this.velocity.z) * accel;
        } else {
            this.velocity.x -= this.velocity.x * decel;
            this.velocity.z -= this.velocity.z * decel;
            if (Math.abs(this.velocity.x) < 0.02) this.velocity.x = 0;
            if (Math.abs(this.velocity.z) < 0.02) this.velocity.z = 0;
        }

        // A carried survivor is moved by Tails; skip own integration so the
        // two do not fight over the same position.
        if (this.isCarried) {
            this.velocity.set(0, 0, 0);
            this.knockbackVel.set(0, 0, 0);
            return;
        }

        let nextX = this.mesh.position.x + this.velocity.x + this.knockbackVel.x;
        let nextZ = this.mesh.position.z + this.velocity.z + this.knockbackVel.z;
        decayKnockback(this);

        let collideX = false, collideZ = false;
        let groundHeight = 6;

        for (let obs of obstacles) {
            const wallTopY = obs.mesh.position.y + 5;
            const playerBaseY = this.mesh.position.y - 6;

            if (checkCircleBoxCollision(nextX, nextZ, this.size, obs.x, obs.z, obs.w, obs.d)) {
                if (playerBaseY >= wallTopY - 0.2) {
                    if (this.vertVel <= 0) {
                        groundHeight = wallTopY + 6;
                    }
                } else if (this.mesh.position.y < wallTopY + 6) {
                    if (checkCircleBoxCollision(nextX, this.mesh.position.z, this.size, obs.x, obs.z, obs.w, obs.d)) collideX = true;
                    if (checkCircleBoxCollision(this.mesh.position.x, nextZ, this.size, obs.x, obs.z, obs.w, obs.d)) collideZ = true;
                }
            }
        }

        if (!collideX) this.mesh.position.x = nextX;
        else { this.velocity.x = 0; this.knockbackVel.x = 0; }

        if (!collideZ) this.mesh.position.z = nextZ;
        else { this.velocity.z = 0; this.knockbackVel.z = 0; }

        // A carried survivor's vertical motion is driven entirely by Tails.
        if (!this.isCarried) {
            let gravity = 0.15;
            if (gameManager && gameManager.dev && gameManager.dev.moonGravity) {
                gravity *= gameManager.devPanel.cfg.gravMult;
            }
            this.vertVel -= gravity;
            this.mesh.position.y += this.vertVel;

            if (this.mesh.position.y <= groundHeight) {
                this.mesh.position.y = groundHeight;
                this.vertVel = 0;
            }
        } else {
            this.vertVel = 0;
        }

        this.resolveWallStuck(obstacles);

        if (this.velocity.lengthSq() > 0.1) {
            // Ease into the new heading along the shortest arc instead of
            // snapping: turning reads smooth, and tiny velocity jitter can no
            // longer flicker the model around to the opposite direction.
            const targetRot = Math.atan2(this.velocity.x, this.velocity.z);
            let rotDelta = targetRot - this.mesh.rotation.y;
            rotDelta = Math.atan2(Math.sin(rotDelta), Math.cos(rotDelta));
            this.mesh.rotation.y += rotDelta * turn;
        }
    }
}
