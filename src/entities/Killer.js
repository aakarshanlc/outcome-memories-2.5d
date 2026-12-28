import * as THREE from 'three';
import { checkCircleBoxCollision, checkCircleCircleCollision } from '../engine/Collision.js';
import { applyKnockback as applyKnockbackImpulse, decayKnockback } from '../engine/Knockback.js';
import { buildNavGrid, computePath } from '../engine/NavGrid.js';
import { KillerVariables } from '../config/KillerVariables.js';
import { OBJLoader } from 'three/addons/loaders/OBJLoader.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { clone as cloneSkinned } from 'three/addons/utils/SkeletonUtils.js';

import tripwireModelUrl from '../assets/models/Tripwire/tdoll.obj';
import tripwireTextureUrl from '../assets/models/Tripwire/player01.png';
import x2011ModelUrl from '../assets/models/2011X/2011x.glb';
import starvedModelUrl from '../assets/models/Starved/starved_eggman.glb';

// Parsed models are cached and cloned on reuse: no re-download/re-parse on
// rematch or when an online client spins up the same killer.
const modelCache = new Map();

function loadObjModel(url, textureUrl) {
    if (modelCache.has(url)) return Promise.resolve(modelCache.get(url).clone(true));
    const textureLoader = new THREE.TextureLoader();
    const loader = new OBJLoader();
    return new Promise((resolve, reject) => {
        textureLoader.load(textureUrl, (texture) => {
            texture.flipY = false;
            texture.colorSpace = THREE.SRGBColorSpace;
            loader.load(url, (obj) => {
                obj.traverse((node) => {
                    if (node.isMesh) {
                        node.material = new THREE.MeshStandardMaterial({ map: texture, transparent: true });
                        node.castShadow = true;
                    }
                });
                modelCache.set(url, obj);
                resolve(obj.clone(true));
            }, undefined, reject);
        }, undefined, reject);
    });
}

// Skinned models (2011X, Starved) must be cloned with SkeletonUtils: a plain
// Object3D.clone() shares the original skeleton, whose bones are not in the
// scene, so the mesh collapses or jumps off-screen.
function cloneGltfScene(scene) {
    const copy = cloneSkinned(scene);
    copy.traverse((node) => {
        if (node.isMesh) {
            node.castShadow = true;
            if (node.isSkinnedMesh) node.frustumCulled = false;
        }
    });
    return copy;
}

function loadGltfModel(url) {
    if (modelCache.has(url)) return Promise.resolve(cloneGltfScene(modelCache.get(url)));
    const loader = new GLTFLoader();
    return new Promise((resolve, reject) => {
        loader.load(url, (gltf) => {
            modelCache.set(url, gltf.scene);
            resolve(cloneGltfScene(gltf.scene));
        }, undefined, reject);
    });
}

// Measures the model bounds as rendered.
// Skinned meshes (2011X, Starved) keep an un-posed bind-pose box on their
// geometry, which was far from the real on-screen size (2011X ended up tiny
// and off-centre). Ask each skinned mesh for its posed box instead.
const _mbTmp = new THREE.Box3();
function computeModelBounds(root, target = new THREE.Box3()) {
    target.makeEmpty();
    root.updateMatrixWorld(true);
    root.traverse((node) => {
        if (!node.isMesh || !node.geometry) return;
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

const SEARCH_OFFSETS = [[16, 0], [0, 16], [-16, 0], [0, -16], [12, 12], [-12, -12]];

export class Killer {
    constructor(scene, controls, color, type = 'Tripwire') {
        this.scene = scene;
        this.controls = controls;
        this.type = type;
        this.config = KillerVariables[type] || KillerVariables['Tripwire'];
        // Tag used by survivor hit reactions (Knuckles' parry only answers
        // attacks from entities carrying this flag).
        this.isKiller = true;

        const geo = new THREE.ConeGeometry(4, 12, 6);
        const mat = new THREE.MeshStandardMaterial({ color: color, emissive: 0x550000 });
        this.mesh = new THREE.Mesh(geo, mat);
        this.mesh.position.y = 6;
        this.mesh.castShadow = true;
        scene.add(this.mesh);

        if (type === 'Tripwire') {
            loadObjModel(tripwireModelUrl, tripwireTextureUrl)
                .then(obj => this.swapMesh(this.setupModel(obj, Math.PI / 2)))
                .catch(err => console.error('Failed to load Tripwire model', err));
        }
        else if (type === '2011X' || type === 'Starved') {
            const modelUrl = type === '2011X' ? x2011ModelUrl : starvedModelUrl;
            loadGltfModel(modelUrl)
                .then(model => this.swapMesh(this.setupModel(model, 0)))
                .catch(err => console.error(`Failed to load ${type} model`, err));
        }

        this.maxSpeed = this.config.speed;
        this.currentSpeed = 1.0;
        this.size = this.config.size;
        this.stunned = 0;
        this.controlId = 'p2';
        this.isAI = false;

        this.velocity = new THREE.Vector3(0, 0, 0);
        this.acceleration = 0.2;
        this.damping = 0.85;

        this.navPath = null;
        this.navPathIndex = 0;
        this.navRepathTimer = 0;
        this.lastPos = { x: 0, z: 0 };
        this.stuckTimer = 0;
        this.unstickTimer = 0;
        this.unstickAngle = 0;

        this.m1State = 'idle';
        this.m1Timer = 0;
        this.m1Cooldown = 0;
        this.m1HitboxCount = 0;
        this.m1AttackAngle = new THREE.Vector3(0, 0, 1);

        this.ability1Cooldown = 0;
        this.ability2Cooldown = 0;

        this.grappleState = 'idle';
        this.grappleTarget = null;
        this.grappleTimer = 0;
        this.grappleLine = null;
        this.grappleProjectile = null;

        this.activeBomb = null;

        this.teleportState = 'idle';
        this.teleportTimer = 0;
        this.trickeryState = 'idle';
        this.trickeryTimer = 0;
        this.trickeryAngle = 0;

        this.lungeState = 'idle';
        this.lungeTimer = 0;
        this.lungeDir = { x: 0, z: 1 };

        this.stunCount = 0;
        this.isRushing = false;
        this.rushTimer = 0;

        this.slowFrames = 0;
        this.slowMult = 1;
        this.emissiveState = null;
        this.losTarget = null;
        this.losResult = false;
        this.losTimer = 0;

        // ---- AI state machine ----
        // patrol -> investigate -> search -> chase -> (recover) -> patrol
        this.aiState = 'patrol';
        this.aiTarget = null;
        this.aiLastKnown = null;
        this.aiSeenTimer = 0;
        this.aiPatrolIdx = -1;
        this.aiInvestigatePos = null;
        this.aiSearchCenter = null;
        this.aiSearchIdx = 0;
        this.aiTimer = 0;
        this.aiHeardFrame = 0;
        // Sight is capped by line of sight and distance, not map-wide.
        this.sightRange = Math.min(this.config.ai?.visionRange || 50, this.config.ai?.sightRange || 50);
        this.hearMult = 2.2;
        this.knockbackVel = new THREE.Vector3(0, 0, 0);
        this.knockbackStagger = 0;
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
    }

    setupModel(model, yawOffset) {
        // Outer group = what swapMesh moves to the entity position. Scale and
        // centering offset live on an inner group so swapMesh cannot wipe them.
        const root = new THREE.Group();
        const yawGroup = new THREE.Group();
        const modelGroup = new THREE.Group();
        modelGroup.rotation.y = yawOffset;
        modelGroup.add(model);
        yawGroup.add(modelGroup);
        root.add(yawGroup);

        const box = computeModelBounds(yawGroup);
        if (box.isEmpty()) return root;

        const size = box.getSize(new THREE.Vector3());
        const targetHeight = 8;
        const scale = size.y > 0 ? targetHeight / size.y : 1;
        yawGroup.scale.setScalar(scale);

        // Centre left/right and front/back, and stand the feet on the floor
        // (the entity origin sits 6 units above the floor).
        const center = box.getCenter(new THREE.Vector3());
        yawGroup.position.set(-center.x * scale, -6 - box.min.y * scale, -center.z * scale);

        return root;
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

    // Traversing the whole model graph every frame was one of the biggest CPU
    // costs in play: only touch materials when the desired glow actually changes.
    setGlow(colorHex) {
        if (this.emissiveState === colorHex) return;
        this.emissiveState = colorHex;
        this.setEmissive(colorHex);
    }

    destroy() {
        if (this.grappleLine) this.removeGrappleLine();
        if (this.activeBomb) this.removeBomb();
        this.scene.remove(this.mesh);
    }

    stun(duration) {
        this.stunned = duration;
        this.setGlow(0xffffff);
        this.velocity.set(0,0,0);
        this.currentSpeed = 1.0;
        // A stunned killer drops whatever it was winding up.
        this.lungeState = 'idle';
        this.lungeTimer = 0;
        this.teleportState = 'idle';
        this.teleportTimer = 0;
        this.trickeryState = 'idle';
        this.trickeryTimer = 0;
        if (this.m1State === 'windup') { this.m1State = 'idle'; this.m1Timer = 0; }
        if (this.grappleState === 'shooting') { this.grappleState = 'idle'; this.removeGrappleLine(); }
        // Recover state: when the stun ends, investigate what was last known.
        if (this.isAI) {
            this.aiTarget = null;
            if (this.aiState === 'chase') this.aiState = 'recover';
        }

        if (this.type === '2011X' && this.config.rush && !this.isRushing) {
            this.stunCount++;
            if (this.stunCount >= this.config.rush.stunThreshold) {
                this.isRushing = true;
                this.rushTimer = this.config.rush.duration;
                this.stunCount = 0;
                this.setGlow(0xff0000);
            }
        }
    }

    applyKnockback(dx, dz, force) {
        applyKnockbackImpulse(this, dx, dz, force, 0);
    }

    resolveWallStuck(obstacles) {
        for (let obs of obstacles) {
            const wallTopY = obs.mesh.position.y + 5;
            const killerBaseY = this.mesh.position.y - 6;
            if (killerBaseY < wallTopY - 0.2) {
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

    update(obstacles, players, gameManager) {
        if (gameManager && gameManager.dev && gameManager.dev.freezeKiller) {
            this.velocity.set(0, 0, 0);
            this.resolveWallStuck(obstacles);
            return;
        }

        if (this.isRushing) {
            this.rushTimer--;
            if (this.rushTimer <= 0) {
                this.isRushing = false;
                this.setGlow(0x550000);
            }
        }

        if (this.stunned > 0) {
            this.stunned--;
            if (this.stunned === 0 && !this.isRushing) this.setGlow(0x550000);
            // Cooldowns keep ticking down while stunned instead of freezing.
            if (this.m1Cooldown > 0) this.m1Cooldown--;
            if (this.ability1Cooldown > 0) this.ability1Cooldown--;
            if (this.ability2Cooldown > 0) this.ability2Cooldown--;
            if (this.slowFrames > 0) this.slowFrames--;
            this.velocity.x *= this.damping; this.velocity.z *= this.damping;
            // Knockback still moves a stunned killer, with wall collision.
            const sx = this.mesh.position.x + this.velocity.x + this.knockbackVel.x;
            const sz = this.mesh.position.z + this.velocity.z + this.knockbackVel.z;
            decayKnockback(this);
            let stunColX = false, stunColZ = false;
            for (let obs of obstacles) {
                const wallTopY = obs.mesh.position.y + 5;
                if (this.mesh.position.y - 6 < wallTopY - 0.2) {
                    if (checkCircleBoxCollision(sx, this.mesh.position.z, this.size, obs.x, obs.z, obs.w, obs.d)) stunColX = true;
                    if (checkCircleBoxCollision(this.mesh.position.x, sz, this.size, obs.x, obs.z, obs.w, obs.d)) stunColZ = true;
                }
            }
            if (!stunColX) this.mesh.position.x = sx; else { this.velocity.x = 0; this.knockbackVel.x = 0; }
            if (!stunColZ) this.mesh.position.z = sz; else { this.velocity.z = 0; this.knockbackVel.z = 0; }
            if (this.knockbackStagger > 0) this.knockbackStagger--;
            this.resolveWallStuck(obstacles);
            return;
        }

        let dx = 0, dz = 0;

        if (this.isAI) {
            this.controls.m1 = false;
            this.controls.ability1 = false;
            this.controls.ability2 = false;
            if (gameManager.matchPhase === 'PREP') {
                // Preparation: the killer can look around but cannot act.
                this.aiState = 'patrol';
                this.aiTarget = null;
            } else {
                const aiDir = this.updateAI(players, obstacles, gameManager);
                if (aiDir) { dx = aiDir.x; dz = aiDir.z; }
            }
        } else {
            if (this.controls.up) dz -= 1;
            if (this.controls.down) dz += 1;
            if (this.controls.left) dx -= 1;
            if (this.controls.right) dx += 1;
        }

        if (dx !== 0 && dz !== 0 && !this.isAI) { dx *= 0.707; dz *= 0.707; }

        // Starved: start a pounce if asked (captures the direction now, the
        // leap itself is locked to it).
        if (this.type === 'Starved' && !this.isRushing) {
            this.tryStartLunge(dx, dz, gameManager);
        }
        // During an active leap the direction is locked.
        if (this.lungeState === 'active') { dx = this.lungeDir.x; dz = this.lungeDir.z; }

        // Staggered by a knockback: the launch owns movement for a moment.
        if (this.knockbackStagger > 0) {
            this.knockbackStagger--;
            dx = 0;
            dz = 0;
        }

        let isMoving = (dx !== 0 || dz !== 0);
        // Ramp to full speed in ~0.4s instead of ~0.8s: the old 0.02 lerp made
        // every direction change feel bogged-down and mushy.
        if (isMoving) this.currentSpeed += (this.maxSpeed - this.currentSpeed) * 0.045;
        else this.currentSpeed += (1.0 - this.currentSpeed) * 0.05;

        let currentSpeed = this.currentSpeed;
        if (this.isRushing) currentSpeed *= this.config.rush.speedMultiplier;
        if (this.lungeState === 'active') currentSpeed *= this.config.abilities.lunge.speedMultiplier;
        else if (this.lungeState === 'windup') currentSpeed *= 0.35;
        if (this.slowFrames > 0) { currentSpeed *= this.slowMult; this.slowFrames--; }

        let targetVx = dx * currentSpeed;
        let targetVz = dz * currentSpeed;
        this.velocity.x += (targetVx - this.velocity.x) * this.acceleration;
        this.velocity.z += (targetVz - this.velocity.z) * this.acceleration;
        if (dx === 0) this.velocity.x *= this.damping;
        if (dz === 0) this.velocity.z *= this.damping;

        let nextX = this.mesh.position.x + this.velocity.x + this.knockbackVel.x;
        let nextZ = this.mesh.position.z + this.velocity.z + this.knockbackVel.z;
        decayKnockback(this);

        let collideX = false, collideZ = false;
        for (let obs of obstacles) {
            const wallTopY = obs.mesh.position.y + 5;
            if (this.mesh.position.y - 6 < wallTopY - 0.2) {
                if (checkCircleBoxCollision(nextX, this.mesh.position.z, this.size, obs.x, obs.z, obs.w, obs.d)) collideX = true;
                if (checkCircleBoxCollision(this.mesh.position.x, nextZ, this.size, obs.x, obs.z, obs.w, obs.d)) collideZ = true;
            }
        }

        if (!collideX) this.mesh.position.x = nextX; else { this.velocity.x = 0; this.knockbackVel.x = 0; }
        if (!collideZ) this.mesh.position.z = nextZ; else { this.velocity.z = 0; this.knockbackVel.z = 0; }

        if (this.velocity.lengthSq() > 0.1) {
            // Eased shortest-arc turn: no angular snapping when reversing.
            const targetRot = Math.atan2(this.velocity.x, this.velocity.z);
            let rotDelta = targetRot - this.mesh.rotation.y;
            rotDelta = Math.atan2(Math.sin(rotDelta), Math.cos(rotDelta));
            this.mesh.rotation.y += rotDelta * 0.3;
        }

        if (this.m1Cooldown > 0) this.m1Cooldown--;
        if (this.ability1Cooldown > 0) this.ability1Cooldown--;
        if (this.ability2Cooldown > 0) this.ability2Cooldown--;

        this.updateM1(players, gameManager, dx, dz);

        if (!this.isRushing) {
            if (this.type === 'Tripwire' && this.config.abilities) {
                this.updateGrapple(players, obstacles, gameManager);
                this.updateBomb(players, obstacles, gameManager);
            }
            if (this.type === '2011X' && this.config.abilities) {
                this.updateTeleport(players, gameManager, obstacles);
                this.updateTrickery(players, gameManager);
            }
            if (this.type === 'Starved' && this.config.abilities) {
                this.stepLunge(players, gameManager);
                this.updateSnare(players, obstacles, gameManager);
            }
        }

        let isWindingUp = false;
        if (this.type === 'Tripwire') {
            if (this.grappleState === 'shooting') isWindingUp = true;
            if (this.activeBomb && this.activeBomb.state === 'flying') isWindingUp = true;
        }
        if (this.type === '2011X') {
            if (this.teleportState === 'windup') isWindingUp = true;
            if (this.trickeryState === 'active') isWindingUp = true;
        }
        if (this.type === 'Starved' && this.lungeState === 'windup') isWindingUp = true;

        if (isWindingUp) {
            const want = Math.floor(Date.now() / 100) % 2 === 0 ? 0xffffff : 0x550000;
            this.setGlow(want);
        } else if (this.type === 'Starved' && this.lungeState === 'active') {
            this.setGlow(0xff3300);
        } else {
            this.setGlow(0x550000);
        }

        this.resolveWallStuck(obstacles);
    }

    // ---- Starved: Pounce (ability 1) ----

    tryStartLunge(dx, dz, gameManager) {
        if (!this.controls.ability1 || this.ability1Cooldown > 0 || this.lungeState !== 'idle') return;
        const cfg = this.config.abilities.lunge;
        this.lungeState = 'windup';
        this.lungeTimer = cfg.windup;
        if (dx !== 0 || dz !== 0) {
            const l = Math.hypot(dx, dz);
            this.lungeDir = { x: dx / l, z: dz / l };
        } else {
            this.lungeDir = { x: Math.sin(this.mesh.rotation.y), z: Math.cos(this.mesh.rotation.y) };
        }
        this.ability1Cooldown = cfg.cooldown;
        gameManager.audio.playSfx(this.type, cfg.sfx);
    }

    stepLunge(players, gameManager) {
        if (this.lungeState === 'windup') {
            this.lungeTimer--;
            if (this.lungeTimer <= 0) {
                this.lungeState = 'active';
                this.lungeTimer = this.config.abilities.lunge.activeDuration;
            }
            return;
        }
        if (this.lungeState !== 'active') return;

        const cfg = this.config.abilities.lunge;
        const reach = this.size + 4;
        const reachSq = reach * reach;
        for (const p of players) {
            if (p.health <= 0 || p.escaped) continue;
            const pdx = p.mesh.position.x - this.mesh.position.x;
            const pdz = p.mesh.position.z - this.mesh.position.z;
            if (pdx * pdx + pdz * pdz > reachSq) continue;
            p.takeDamage(cfg.damage, this);
            if (p.health > 0) {
                const kl = Math.hypot(pdx, pdz) || 1;
                p.applyKnockback(pdx / kl, pdz / kl, cfg.knockback);
                p.hitSpeedBoost = 30; // survivors get a short scramble boost after being launched
            }
            this.lungeState = 'idle';
            this.lungeTimer = 0;
            return;
        }

        this.lungeTimer--;
        if (this.lungeTimer <= 0) this.lungeState = 'idle';
    }

    // ---- Starved: Snare Toss (ability 2) ----

    updateSnare(players, obstacles, gameManager) {
        const cfg = this.config.abilities.snare;
        if (!cfg) return;
        if (!this.controls.ability2 || this.ability2Cooldown > 0) return;

        let target = null;
        let minDistSq = cfg.range * cfg.range;
        for (const p of players) {
            if (p.health <= 0 || p.escaped) continue;
            const pdx = p.mesh.position.x - this.mesh.position.x;
            const pdz = p.mesh.position.z - this.mesh.position.z;
            const dSq = pdx * pdx + pdz * pdz;
            if (dSq < minDistSq && this.hasLineOfSight(p, obstacles)) {
                minDistSq = dSq;
                target = p;
            }
        }
        if (!target) return;

        const dx = target.mesh.position.x - this.mesh.position.x;
        const dz = target.mesh.position.z - this.mesh.position.z;
        const dist = Math.hypot(dx, dz) || 1;

        gameManager.spawnProjectile(
            this.mesh.position.x, this.mesh.position.z,
            dx / dist, dz / dist, this,
            { side: 'survivor', root: cfg.rootDuration, damage: cfg.damage, speed: cfg.projectileSpeed, color: 0x9be564 }
        );
        this.ability2Cooldown = cfg.cooldown;
        gameManager.audio.playSfx(this.type, cfg.sfx);
    }

    hasLineOfSight(target, obstacles) {
        // The raw sweep runs up to ~45 x obstacles per call and is asked for nearly
        // every tick by the AI: reuse a stale-free-by-5-ticks result per target.
        if (this.losTarget === target && this.losTimer > 0) {
            this.losTimer--;
            return this.losResult;
        }
        this.losTarget = target;
        this.losTimer = 5;
        this.losResult = this.computeLineOfSight(target, obstacles);
        return this.losResult;
    }

    computeLineOfSight(target, obstacles) {
        const sx = this.mesh.position.x, sz = this.mesh.position.z;
        const dx = target.mesh.position.x - sx;
        const dz = target.mesh.position.z - sz;
        const dist = Math.hypot(dx, dz);
        if (dist < 0.001) return true;

        const steps = Math.max(1, Math.ceil(dist / 4));
        for (let i = 1; i <= steps; i++) {
            const t = i / steps;
            const px = sx + dx * t;
            const pz = sz + dz * t;
            for (let obs of obstacles) {
                if (checkCircleBoxCollision(px, pz, this.size, obs.x, obs.z, obs.w, obs.d)) return false;
            }
        }
        return true;
    }

    updateStuckDetection() {
        const moved = Math.hypot(this.mesh.position.x - this.lastPos.x, this.mesh.position.z - this.lastPos.z);
        this.lastPos = { x: this.mesh.position.x, z: this.mesh.position.z };
        if (moved < 0.5) this.stuckTimer++; else this.stuckTimer = 0;
        if (this.stuckTimer > 45) {
            this.stuckTimer = 0;
            this.navRepathTimer = 0;
            this.unstickTimer = 30;
            this.unstickAngle = Math.random() * Math.PI * 2;
        }
    }

    buildNavGrid(obstacles) {
        return buildNavGrid(obstacles, this.size + 0.5);
    }

    // ---- AI state machine ----
    // Perception is limited to line of sight inside sightRange plus fresh
    // noise events. The killer never reads survivor positions it has not seen
    // or heard.
    updateAI(players, obstacles, gm) {
        const px = this.mesh.position.x, pz = this.mesh.position.z;

        let visible = null, visibleDist = Infinity;
        for (const p of players) {
            if (p.health <= 0 || p.escaped) continue;
            const d = Math.hypot(p.mesh.position.x - px, p.mesh.position.z - pz);
            if (d > this.sightRange + p.size) continue;
            if (d > 12 && !this.hasLineOfSight(p, obstacles)) continue;
            if (d < visibleDist) { visibleDist = d; visible = p; }
        }

        // Hearing: recent noises inside earshot (loudness * hearMult).
        let heard = null;
        if (gm.noises && gm.noises.length) {
            let best = Infinity;
            for (const n of gm.noises) {
                if (n.frame <= this.aiHeardFrame) continue;
                if (gm.frameCount - n.frame > 150) continue;
                const d = Math.hypot(n.x - px, n.z - pz);
                if (d > n.loud * this.hearMult) continue;
                if (d < best) { best = d; heard = n; }
            }
        }

        if (visible) {
            this.aiTarget = visible;
            this.aiLastKnown = { x: visible.mesh.position.x, z: visible.mesh.position.z };
            this.aiSeenTimer = 0;
            this.aiState = 'chase';
        } else {
            this.aiTarget = null;
            this.aiSeenTimer++;
            if (this.aiState === 'chase' && this.aiSeenTimer > 75) {
                this.aiState = 'investigate';
                this.aiInvestigatePos = this.aiLastKnown ? { ...this.aiLastKnown } : null;
                this.aiTimer = 240;
            }
        }

        if (heard && this.aiState !== 'chase') {
            this.aiHeardFrame = heard.frame;
            this.aiState = 'investigate';
            this.aiInvestigatePos = { x: heard.x, z: heard.z };
            this.aiTimer = 240;
        }

        if (this.aiState === 'recover') {
            this.aiState = this.aiLastKnown ? 'investigate' : 'patrol';
            this.aiInvestigatePos = this.aiLastKnown ? { ...this.aiLastKnown } : null;
            this.aiTimer = 240;
        }

        this.updateStuckDetection();
        if (this.unstickTimer > 0) {
            this.unstickTimer--;
            return { x: Math.sin(this.unstickAngle), z: Math.cos(this.unstickAngle) };
        }

        const attackRange = this.config.ai?.attackRange || 12;

        if (this.aiState === 'chase') {
            if (visible) {
                const dist = visibleDist;
                this.attackAbilities(visible, dist, obstacles);
                if (dist <= attackRange) {
                    this.controls.m1 = true;
                    return null;
                }
                const tdx = visible.mesh.position.x - px;
                const tdz = visible.mesh.position.z - pz;
                if (dist < 16 || this.hasLineOfSight(visible, obstacles)) {
                    return { x: tdx / (dist || 1), z: tdz / (dist || 1) };
                }
                if (this.aiLastKnown) {
                    const dir = this.navMoveTo(this.aiLastKnown.x, this.aiLastKnown.z, obstacles);
                    if (dir) return dir;
                }
                return { x: tdx / (dist || 1), z: tdz / (dist || 1) };
            }
            if (this.aiLastKnown) {
                const d = Math.hypot(this.aiLastKnown.x - px, this.aiLastKnown.z - pz);
                if (d < 8) {
                    this.startSearch(this.aiLastKnown.x, this.aiLastKnown.z);
                } else {
                    const dir = this.navMoveTo(this.aiLastKnown.x, this.aiLastKnown.z, obstacles);
                    if (dir) return dir;
                }
            }
        }

        if (this.aiState === 'investigate') {
            const pos = this.aiInvestigatePos;
            if (!pos) {
                this.aiState = 'patrol';
            } else {
                this.aiTimer--;
                const d = Math.hypot(pos.x - px, pos.z - pz);
                if (d < 8 || this.aiTimer <= 0) {
                    this.startSearch(pos.x, pos.z);
                } else {
                    const dir = this.navMoveTo(pos.x, pos.z, obstacles);
                    if (dir) return dir;
                    this.startSearch(pos.x, pos.z);
                }
            }
        }

        if (this.aiState === 'search') {
            this.aiTimer--;
            if (this.aiTimer <= 0) {
                this.aiState = 'patrol';
            } else {
                const c = this.aiSearchCenter;
                const off = SEARCH_OFFSETS[this.aiSearchIdx % SEARCH_OFFSETS.length];
                const sx = Math.max(-88, Math.min(88, c.x + off[0]));
                const sz = Math.max(-88, Math.min(88, c.z + off[1]));
                if (Math.hypot(sx - px, sz - pz) < 6) {
                    this.aiSearchIdx++;
                    this.aiTimer -= 24;
                }
                const dir = this.navMoveTo(sx, sz, obstacles);
                if (dir) return dir;
                this.aiSearchIdx++;
            }
        }

        this.aiState = 'patrol';
        return this.patrolDirection(obstacles, gm);
    }

    attackAbilities(target, dist, obstacles) {
        if (this.isRushing) return;
        if (this.type === 'Tripwire' && this.config.abilities) {
            this.controls.ability1 = (dist <= (this.config.abilities.grapple?.range || 60) && this.ability1Cooldown <= 0 && this.hasLineOfSight(target, obstacles));
            this.controls.ability2 = (dist <= (this.config.abilities.bomb?.throwRange || 80) && this.ability2Cooldown <= 0);
        }
        if (this.type === '2011X' && this.config.abilities) {
            this.controls.ability1 = (dist <= 60 && this.ability1Cooldown <= 0);
            this.controls.ability2 = (dist <= 50 && this.ability2Cooldown <= 0);
        }
        if (this.type === 'Starved' && this.config.abilities) {
            const snareCfg = this.config.abilities.snare;
            this.controls.ability1 = (this.lungeState === 'idle' && this.ability1Cooldown <= 0 && dist <= 34 && dist > 10);
            this.controls.ability2 = (this.ability2Cooldown <= 0 && dist > 18 && dist <= snareCfg.range && this.hasLineOfSight(target, obstacles));
        }
    }

    startSearch(x, z) {
        this.aiState = 'search';
        this.aiSearchCenter = { x, z };
        this.aiSearchIdx = 0;
        this.aiTimer = 150;
        this.navGoal = null;
    }

    patrolDirection(obstacles, gm) {
        const pts = gm.getPatrolPoints ? gm.getPatrolPoints() : [];
        if (!pts.length) return null;
        let idx = this.aiPatrolIdx;
        if (idx < 0 || idx >= pts.length) idx = Math.floor(Math.random() * pts.length);
        let pt = pts[idx];
        const px = this.mesh.position.x, pz = this.mesh.position.z;
        if (Math.hypot(pt.x - px, pt.z - pz) < 8 || this.aiTimer <= 0) {
            // Pick a new point, never the same one twice in a row.
            let next = Math.floor(Math.random() * pts.length);
            for (let t = 0; t < 5 && next === idx; t++) next = Math.floor(Math.random() * pts.length);
            idx = next;
            pt = pts[idx];
            this.aiPatrolIdx = idx;
            this.aiTimer = 600; // route timeout: repick if a patrol leg is blocked
            this.navGoal = null;
        } else {
            this.aiTimer--;
        }
        const dir = this.navMoveTo(pt.x, pt.z, obstacles);
        if (dir) return dir;
        const dx = pt.x - px, dz = pt.z - pz;
        const d = Math.hypot(dx, dz) || 1;
        return { x: dx / d, z: dz / d };
    }

    // Path to an arbitrary point (patrol / investigate / search / last known).
    navMoveTo(x, z, obstacles) {
        const px = this.mesh.position.x, pz = this.mesh.position.z;
        const goalMoved = !this.navGoal || Math.hypot(this.navGoal.x - x, this.navGoal.z - z) > 8;
        this.navRepathTimer--;
        if (this.navRepathTimer <= 0 || goalMoved || !this.navPath) {
            this.navRepathTimer = 20;
            this.navGoal = { x, z };
            const grid = this.buildNavGrid(obstacles);
            this.navPath = computePath(px, pz, x, z, grid);
            this.navPathIndex = this.navPath ? Math.min(1, this.navPath.length - 1) : 0;
        }
        const path = this.navPath;
        if (!path || path.length === 0) return null;
        let idx = this.navPathIndex;
        while (idx < path.length - 1 &&
               Math.hypot(path[idx].x - px, path[idx].z - pz) < 5) {
            idx++;
        }
        this.navPathIndex = idx;
        const wdx = path[idx].x - px;
        const wdz = path[idx].z - pz;
        const wdist = Math.hypot(wdx, wdz);
        if (wdist < 0.001) return null;
        return { x: wdx / wdist, z: wdz / wdist };
    }

    updateM1(players, gameManager, dx, dz) {
        if (this.controls.m1 && this.m1State === 'idle' && this.m1Cooldown <= 0) {
            this.m1State = 'windup';
            this.m1Timer = this.config.m1.windup || 0;
            this.m1HitboxCount = 0;
            if (dx !== 0 || dz !== 0) { this.m1AttackAngle.set(dx, 0, dz).normalize(); }
            else { this.m1AttackAngle.set(Math.sin(this.mesh.rotation.y), 0, Math.cos(this.mesh.rotation.y)).normalize(); }

            gameManager.audio.playSfx(this.type, this.config.m1.sfx);
        }

        if (this.m1State === 'windup') {
            if (this.m1Timer <= 0) { this.m1State = 'attacking'; this.m1Timer = this.config.m1.attackDuration || this.config.m1.duration; }
            this.m1Timer--;
        }

        if (this.m1State === 'attacking') {
            const maxHits = this.config.m1.hitCount || 1;
            const spawnCondition = this.config.m1.hitCount ? (this.m1Timer % 2 === 0) : (this.m1HitboxCount === 0);
            if (spawnCondition && this.m1HitboxCount < maxHits) {
                const hx = this.mesh.position.x + this.m1AttackAngle.x * 10;
                const hz = this.mesh.position.z + this.m1AttackAngle.z * 10;
                let type = this.config.m1.hitboxType;
                let data = this.config.m1.applyBleed ? { applyBleed: true, bleedDuration: this.config.m1.bleedDuration || 180 } : null;

                const hw = this.config.m1.hitboxWidth || 20;
                const hd = this.config.m1.hitboxDepth || 20;
                gameManager.spawnHitbox(hx, hz, 0, 10, this, type, this.config.m1.damage, data, 'box', hw, hd);
                this.m1HitboxCount++;
            }
            this.m1Timer--;
            if (this.m1Timer <= 0 || this.m1HitboxCount >= maxHits) { this.m1State = 'idle'; this.m1Cooldown = this.config.m1.cooldown || 60; }
        }
    }

    updateTeleport(players, gameManager, obstacles) {
        const tpCfg = this.config.abilities.teleport;
        if (this.controls.ability1 && this.ability1Cooldown <= 0 && this.teleportState === 'idle') {
            this.teleportState = 'windup';
            this.teleportTimer = tpCfg.windup;
            this.ability1Cooldown = tpCfg.cooldown;
            gameManager.audio.playSfx(this.type, tpCfg.sfx);
        }

        if (this.teleportState === 'windup') {
            this.teleportTimer--;
            if (this.teleportTimer <= 0) {
                // Pick a random living survivor, then try landing spots around
                // them until one is clear of walls (never teleport into geometry).
                const alive = players.filter(p => p && p.health > 0 && !p.escaped);
                const target = alive.length ? alive[Math.floor(Math.random() * alive.length)] : null;
                if (target && obstacles) {
                    for (let attempt = 0; attempt < 16; attempt++) {
                        const angle = Math.random() * Math.PI * 2;
                        const tx = Math.max(-90, Math.min(90, target.mesh.position.x + Math.cos(angle) * 20));
                        const tz = Math.max(-90, Math.min(90, target.mesh.position.z + Math.sin(angle) * 20));
                        if (this.posBlocked(tx, tz, this.size + 0.5, obstacles)) continue;
                        this.mesh.position.x = tx;
                        this.mesh.position.z = tz;
                        gameManager.spawnHitbox(tx, tz, tpCfg.arriveRadius, 10, this, 'teleport_arrive', 0, { applyBleed: true, bleedDuration: tpCfg.bleedDuration }, 'sphere');
                        break;
                    }
                }
                this.navPath = null;
                this.navRepathTimer = 0;
                this.teleportState = 'idle';
            }
        }
    }

    updateTrickery(players, gameManager) {
        const trickCfg = this.config.abilities.gods_trickery;
        if (this.controls.ability2 && this.ability2Cooldown <= 0 && this.trickeryState === 'idle') {
            this.trickeryState = 'active';
            this.trickeryTimer = trickCfg.duration;
            this.ability2Cooldown = trickCfg.cooldown;
            gameManager.audio.playSfx(this.type, trickCfg.sfx);

            let target = null;
            let minDist = Infinity;
            players.forEach(p => {
                if (p.health > 0) {
                    let d = Math.hypot(p.mesh.position.x - this.mesh.position.x, p.mesh.position.z - this.mesh.position.z);
                    if (d < minDist) { minDist = d; target = p; }
                }
            });
            if (target) {
                this.trickeryAngle = Math.atan2(target.mesh.position.z - this.mesh.position.z, target.mesh.position.x - this.mesh.position.x);
            } else {
                this.trickeryAngle = this.mesh.rotation.y;
            }
        }

        if (this.trickeryState === 'active') {
            this.trickeryTimer--;

            if (this.trickeryTimer % 10 === 0) {
                const offset = (1 - this.trickeryTimer / trickCfg.duration) * trickCfg.hitboxSpacing * trickCfg.hitboxCount;
                const hx = this.mesh.position.x + Math.cos(this.trickeryAngle) * (offset + 10);
                const hz = this.mesh.position.z + Math.sin(this.trickeryAngle) * (offset + 10);
                gameManager.spawnHitbox(hx, hz, 0, 10, this, 'gods_trickery', 0, { invertDuration: trickCfg.invertDuration }, 'box', trickCfg.hitboxWidth, trickCfg.hitboxDepth);
            }

            if (this.trickeryTimer <= 0) {
                this.trickeryState = 'idle';
            }
        }
    }

    updateGrapple(players, obstacles, gameManager) {
        const cfg = this.config.abilities.grapple;
        if (!cfg) return;

        if (this.grappleState === 'idle') {
            if (this.controls.ability1 && this.ability1Cooldown <= 0) {
                let target = null;
                let minDist = Infinity;
                players.forEach(p => {
                    if (p.health > 0) {
                        let d = Math.hypot(p.mesh.position.x - this.mesh.position.x, p.mesh.position.z - this.mesh.position.z);
                        if (d < minDist) {
                            minDist = d; target = p;
                        }
                    }
                });

                if (target && minDist <= cfg.range && this.hasLineOfSight(target, obstacles)) {
                    this.grappleState = 'shooting';
                    this.grappleTarget = target;
                    this.grappleProjectile = { x: this.mesh.position.x, z: this.mesh.position.z };
                    this.ability1Cooldown = cfg.cooldown;
                    gameManager.audio.playSfx(this.type, cfg.sfx);

                    const material = new THREE.LineBasicMaterial({ color: 0xff0000 });
                    const geometry = new THREE.BufferGeometry();
                    geometry.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3));
                    this.grappleLine = new THREE.Line(geometry, material);
                    this.grappleLine.frustumCulled = false;
                    this.scene.add(this.grappleLine);
                    this.updateGrappleLine(this.grappleProjectile.x, this.grappleProjectile.z);
                }
            }
        }
        else if (this.grappleState === 'shooting') {
            if (!this.grappleTarget || this.grappleTarget.health <= 0) {
                this.grappleState = 'idle';
                this.removeGrappleLine();
                return;
            }

            const dx = this.grappleTarget.mesh.position.x - this.grappleProjectile.x;
            const dz = this.grappleTarget.mesh.position.z - this.grappleProjectile.z;
            const dist = Math.hypot(dx, dz);

            if (dist > 0) {
                this.grappleProjectile.x += (dx / dist) * cfg.projectileSpeed;
                this.grappleProjectile.z += (dz / dist) * cfg.projectileSpeed;
            }

            this.updateGrappleLine(this.grappleProjectile.x, this.grappleProjectile.z);

            if (Math.hypot(this.grappleTarget.mesh.position.x - this.grappleProjectile.x, this.grappleTarget.mesh.position.z - this.grappleProjectile.z) < 5 + this.grappleTarget.size) {
                this.grappleTarget.takeDamage(cfg.damage, this);
                this.grappleState = 'dragging';
                this.grappleTimer = cfg.dragDuration;
            } else {
                let hitWall = false;
                for (let obs of obstacles) {
                    if (checkCircleBoxCollision(this.grappleProjectile.x, this.grappleProjectile.z, 2, obs.x, obs.z, obs.w, obs.d)) {
                        hitWall = true; break;
                    }
                }
                const distFromKiller = Math.hypot(this.grappleProjectile.x - this.mesh.position.x, this.grappleProjectile.z - this.mesh.position.z);
                if (hitWall || distFromKiller > cfg.range) {
                    this.grappleState = 'idle';
                    this.removeGrappleLine();
                }
            }
        }
        else if (this.grappleState === 'dragging') {
            if (this.grappleTarget && this.grappleTarget.health > 0) {
                const dx = this.mesh.position.x - this.grappleTarget.mesh.position.x;
                const dz = this.mesh.position.z - this.grappleTarget.mesh.position.z;
                const dist = Math.hypot(dx, dz);

                if (dist > 5) {
                    const t = this.grappleTarget;
                    const stepX = (dx / dist) * cfg.dragSpeed;
                    const stepZ = (dz / dist) * cfg.dragSpeed;
                    if (!this.posBlocked(t.mesh.position.x + stepX, t.mesh.position.z, t.size, obstacles)) t.mesh.position.x += stepX;
                    if (!this.posBlocked(t.mesh.position.x, t.mesh.position.z + stepZ, t.size, obstacles)) t.mesh.position.z += stepZ;

                    this.updateGrappleLine(t.mesh.position.x, t.mesh.position.z);
                } else {
                    this.grappleState = 'idle';
                    this.removeGrappleLine();
                }

                this.grappleTimer--;
                if (this.grappleTimer <= 0) {
                    this.grappleState = 'idle';
                    this.removeGrappleLine();
                }
            } else {
                this.grappleState = 'idle';
                this.removeGrappleLine();
            }
        }
    }

    posBlocked(x, z, size, obstacles) {
        for (let obs of obstacles) {
            if (checkCircleBoxCollision(x, z, size, obs.x, obs.z, obs.w, obs.d)) return true;
        }
        return false;
    }

    removeGrappleLine() {
        if (this.grappleLine) {
            this.scene.remove(this.grappleLine);
            this.grappleLine.geometry.dispose();
            this.grappleLine.material.dispose();
            this.grappleLine = null;
        }
    }

    // Updates the 2-point line in place: setFromPoints rebuilt (and reallocated)
    // the position buffer every frame the grapple was alive.
    updateGrappleLine(x2, z2) {
        if (!this.grappleLine) return;
        const pos = this.grappleLine.geometry.attributes.position;
        pos.setXYZ(0, this.mesh.position.x, 6, this.mesh.position.z);
        pos.setXYZ(1, x2, 6, z2);
        pos.needsUpdate = true;
    }

    updateBomb(players, obstacles, gameManager) {
        const cfg = this.config.abilities.bomb;
        if (!cfg) return;

        if (this.controls.ability2 && this.ability2Cooldown <= 0 && !this.activeBomb) {
            const geo = new THREE.SphereGeometry(3, 8, 8);
            const mat = new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0x550000 });
            const mesh = new THREE.Mesh(geo, mat);
            mesh.position.copy(this.mesh.position);
            mesh.position.y = 3;
            this.scene.add(mesh);

            this.activeBomb = {
                mesh: mesh,
                state: 'placed',
                vx: 0,
                vz: 0,
                lifetime: cfg.lifetime,
                placeTimer: 180
            };
            this.ability2Cooldown = cfg.cooldown;
            gameManager.audio.playSfx(this.type, cfg.sfx);
        } else if (this.controls.ability2 && this.activeBomb && this.activeBomb.state === 'placed' && this.activeBomb.placeTimer <= 0) {
            let target = null;
            let minDist = Infinity;
            players.forEach(p => {
                if (p.health > 0) {
                    let d = Math.hypot(p.mesh.position.x - this.mesh.position.x, p.mesh.position.z - this.mesh.position.z);
                    if (d < minDist) {
                        minDist = d; target = p;
                    }
                }
            });

            if (target) {
                const bomb = this.activeBomb;
                const dx = target.mesh.position.x - bomb.mesh.position.x;
                const dz = target.mesh.position.z - bomb.mesh.position.z;
                const dist = Math.hypot(dx, dz) || 1;
                bomb.vx = (dx / dist) * cfg.launchSpeed;
                bomb.vz = (dz / dist) * cfg.launchSpeed;
                bomb.state = 'flying';
                gameManager.audio.playSfx(this.type, cfg.sfx);
            }
        }

        if (this.activeBomb) {
            let bomb = this.activeBomb;
            bomb.lifetime--;
            if (bomb.placeTimer > 0) bomb.placeTimer--;

            if (bomb.state === 'flying') {
                bomb.mesh.position.x += bomb.vx;
                bomb.mesh.position.z += bomb.vz;

                let hitWall = false;
                for (let obs of obstacles) {
                    const wallTopY = obs.mesh.position.y + 5;
                    if (bomb.mesh.position.y < wallTopY) {
                        if (checkCircleBoxCollision(bomb.mesh.position.x, bomb.mesh.position.z, 3, obs.x, obs.z, obs.w, obs.d)) {
                            hitWall = true; break;
                        }
                    }
                }

                let hitPlayer = null;
                players.forEach(p => {
                    if (p.health > 0) {
                        if (Math.hypot(p.mesh.position.x - bomb.mesh.position.x, p.mesh.position.z - bomb.mesh.position.z) < 5 + p.size) {
                            hitPlayer = p;
                        }
                    }
                });

                if (hitPlayer) {
                    hitPlayer.takeDamage(cfg.impactDamage, this);
                    players.forEach(p => {
                        if (p.health > 0 && p !== hitPlayer) {
                            if (Math.hypot(p.mesh.position.x - bomb.mesh.position.x, p.mesh.position.z - bomb.mesh.position.z) < cfg.explodeRadius) {
                                p.takeDamage(cfg.aoeDamage, this);
                            }
                        }
                    });
                    gameManager.audio.playSfx(this.type, cfg.explosionSfx);
                    this.removeBomb();
                } else if (hitWall) {
                    bomb.state = 'proximity';
                }
            } else if (bomb.state === 'proximity') {
                let triggered = false;
                players.forEach(p => {
                    if (p.health > 0) {
                        if (Math.hypot(p.mesh.position.x - bomb.mesh.position.x, p.mesh.position.z - bomb.mesh.position.z) < cfg.proximityRadius) {
                            triggered = true;
                        }
                    }
                });

                if (triggered) {
                    players.forEach(p => {
                        if (p.health > 0) {
                            if (Math.hypot(p.mesh.position.x - bomb.mesh.position.x, p.mesh.position.z - bomb.mesh.position.z) < cfg.explodeRadius) {
                                p.takeDamage(cfg.proximityDamage, this);
                            }
                        }
                    });
                    gameManager.audio.playSfx(this.type, cfg.explosionSfx);
                    this.removeBomb();
                }
            }

            if (bomb.lifetime <= 0) this.removeBomb();
        }
    }

    removeBomb() {
        if (this.activeBomb) {
            this.scene.remove(this.activeBomb.mesh);
            this.activeBomb.mesh.geometry.dispose();
            this.activeBomb.mesh.material.dispose();
            this.activeBomb = null;
        }
    }
}
