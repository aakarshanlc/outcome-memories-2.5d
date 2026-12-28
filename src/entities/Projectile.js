import * as THREE from 'three';
import { checkCircleCircleCollision } from '../engine/Collision.js';

// Shared projectile assets: one sphere geometry, one material per color.
const projGeo = new THREE.SphereGeometry(1.5, 8, 8);
const matCache = new Map();
function getProjMat(color) {
    let m = matCache.get(color);
    if (!m) {
        m = new THREE.MeshBasicMaterial({ color });
        matCache.set(color, m);
    }
    return m;
}

// Projectiles are either survivor-fired (Tails' gun: stuns the killer;
// Blaze's Sol Flame: knockback + slow burst) or killer-fired (Starved's snare:
// damages and roots the survivor). opts:
//   side:        'killer' (hits killers) | 'survivor' (hits survivors)
//   stun:        stun duration for killer hits
//   knockback:   knockback force for killer hits
//   slow/slowMult: slow duration (ticks) and speed multiplier for killer hits
//   burstRadius: if set, the hit bursts and affects every killer in this radius
//   maxAge:      ticks before the projectile fades out
//   root:        root duration for survivor hits
//   damage:      damage for survivor hits
export class Projectile {
    constructor(scene, x, z, dx, dz, owner, opts = {}) {
        this.scene = scene;
        this.x = x; this.z = z;
        this.dx = dx; this.dz = dz;
        this.owner = owner;
        this.side = opts.side || 'killer';
        this.stunDuration = opts.stun || 0;
        this.knockback = opts.knockback || 0;
        this.slowDuration = opts.slow || 0;
        this.slowMult = opts.slowMult || 1;
        this.burstRadius = opts.burstRadius || 0;
        this.rootDuration = opts.root || 0;
        this.damage = opts.damage || 0;
        this.speed = opts.speed || 3.0;
        this.maxAge = opts.maxAge || 300;
        this.scale = opts.scale || 1;
        this.radius = 1.5 * this.scale;
        this.visualOnly = !!opts.visual;
        this.active = true;
        this.age = 0;

        this.mesh = new THREE.Mesh(projGeo, getProjMat(opts.color || 0xffff00));
        this.mesh.scale.setScalar(this.scale);
        this.mesh.position.set(x, 8, z);
        scene.add(this.mesh);
    }

    applyKillerHit(k, fromX, fromZ) {
        if (this.stunDuration > 0) k.stun(this.stunDuration);
        if (this.knockback > 0 && k.applyKnockback) {
            let kx = k.mesh.position.x - fromX;
            let kz = k.mesh.position.z - fromZ;
            if (kx === 0 && kz === 0) { kx = this.dx; kz = this.dz; }
            k.applyKnockback(kx, kz, this.knockback);
        }
        if (this.slowDuration > 0) {
            k.slowFrames = Math.max(k.slowFrames || 0, this.slowDuration);
            k.slowMult = this.slowMult;
        }
    }

    update(killers, players) {
        this.age++;
        this.x += this.dx * this.speed;
        this.z += this.dz * this.speed;
        this.mesh.position.x = this.x;
        this.mesh.position.z = this.z;
        this.mesh.rotation.x += 0.3;
        this.mesh.rotation.y += 0.2;

        if (Math.abs(this.x) > 100 || Math.abs(this.z) > 100 || this.age > this.maxAge) {
            this.destroy();
            return;
        }

        if (this.visualOnly) return;

        if (this.side === 'killer') {
            let hit = false;
            for (let k of killers) {
                if (checkCircleCircleCollision(this.x, this.z, this.radius, k.mesh.position.x, k.mesh.position.z, k.size)) {
                    hit = true;
                    if (!this.burstRadius) this.applyKillerHit(k, this.x, this.z);
                    break;
                }
            }
            if (hit) {
                if (this.burstRadius) {
                    for (let k of killers) {
                        const dx = k.mesh.position.x - this.x;
                        const dz = k.mesh.position.z - this.z;
                        if (Math.hypot(dx, dz) <= this.burstRadius + k.size) this.applyKillerHit(k, this.x, this.z);
                    }
                }
                this.destroy();
                return;
            }
        } else if (players) {
            for (let p of players) {
                if (p.health <= 0 || p.escaped) continue;
                if (checkCircleCircleCollision(this.x, this.z, this.radius, p.mesh.position.x, p.mesh.position.z, p.size)) {
                    if (this.damage > 0) p.takeDamage(this.damage, this.owner);
                    if (this.rootDuration > 0 && p.health > 0) p.rootTimer = Math.max(p.rootTimer || 0, this.rootDuration);
                    this.destroy();
                    return;
                }
            }
        }
    }

    destroy() {
        if (!this.active) return;
        this.active = false;
        this.scene.remove(this.mesh);
        // Geometry/material are shared or cached - nothing to dispose.
    }
}
