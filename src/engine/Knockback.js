// Shared knockback for survivors and the killer.
//
// An impulse is a starting speed (units per tick) along a unit direction.
// Every tick the speed decays by KB_DAMP and the entity integrates it into its
// own movement with wall collision. Distance pushed = speed / (1 - KB_DAMP),
// so with KB_SCALE = 0.22, `force` is roughly total distance * 0.64.
//
// applyKnockback() also sets a short stagger on the entity. While the stagger
// runs, the entity cannot steer against the push, so a launch always reads
// clearly instead of being walked off by the player or the killer AI.

export const KB_SCALE = 0.22;
export const KB_DAMP = 0.86;
export const KB_MIN = 0.04;
export const KB_MAX_SPEED = 5;

export function applyKnockback(entity, dx, dz, force, resist = 0) {
    const len = Math.hypot(dx, dz);
    if (!len || !(force > 0)) return;

    const f = force * KB_SCALE * Math.max(0, 1 - resist);
    const kb = entity.knockbackVel;
    let vx = kb.x + (dx / len) * f;
    let vz = kb.z + (dz / len) * f;
    const speed = Math.hypot(vx, vz);
    if (speed > KB_MAX_SPEED) {
        const scale = KB_MAX_SPEED / speed;
        vx *= scale;
        vz *= scale;
    }
    kb.x = vx;
    kb.z = vz;

    const stagger = Math.max(6, Math.round(Math.min(speed, KB_MAX_SPEED) * 2.5));
    entity.knockbackStagger = Math.max(entity.knockbackStagger || 0, stagger);
    // A launch cancels dashes and lunges: neither can plow through it.
    if (entity.dashActive > 0) entity.dashActive = 0;
    if (entity.creamDashTimer > 0) entity.creamDashTimer = 0;
    if (entity.lungeState) { entity.lungeState = 'idle'; entity.lungeTimer = 0; }
}

export function decayKnockback(entity) {
    const kb = entity.knockbackVel;
    kb.x *= KB_DAMP;
    kb.z *= KB_DAMP;
    if (Math.abs(kb.x) < KB_MIN) kb.x = 0;
    if (Math.abs(kb.z) < KB_MIN) kb.z = 0;
}

export function clearKnockback(entity) {
    entity.knockbackVel.set(0, 0, 0);
    entity.knockbackStagger = 0;
}
