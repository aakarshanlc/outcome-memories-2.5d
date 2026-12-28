export const KillerVariables = {
    'Tripwire': {
        speed: 1.2,
        size: 4,
        m1: { cooldown: 60, windup: 30, duration: 10, damage: 10, hitboxWidth: 20, hitboxDepth: 20, hitboxType: 'killer_m1', sfx: 'm1' },
        abilities: {
            grapple: { cooldown: 360, range: 60, projectileSpeed: 3.5, damage: 8, dragDuration: 30, dragSpeed: 2, sfx: 'grapple' },
            bomb: {
                cooldown: 360,
                throwRange: 60,
                throwSpeed: 2,
                launchSpeed: 2.5,
                explodeRadius: 35,
                impactDamage: 16,
                aoeDamage: 8,
                proximityDamage: 10,
                proximityRadius: 30,
                lifetime: 900,
                sfx: 'bomb_throw',
                explosionSfx: 'bomb_explode'
            }
        },
        ai: { attackRange: 30 }
    },
    '2011X': {
        speed: 1.25,
        size: 4,
        m1: { cooldown: 45, windup: 30, attackDuration: 12, hitCount: 5, damage: 5, hitboxWidth: 17.5, hitboxDepth: 12, hitboxType: 'killer_m1_2011x', applyBleed: true, bleedDuration: 120, sfx: 'killer_m1', hitSfx: 'killer_m1_hit' },
        abilities: {
            teleport: { cooldown: 660, windup: 90, arriveRadius: 20, bleedDuration: 90, sfx: 'teleport' },
            gods_trickery: { cooldown: 900, duration: 60, hitboxCount: 6, hitboxSpacing: 3, hitboxWidth: 10, hitboxDepth: 10, invertDuration: 120, sfx: 'trickery' }
        },
        rush: { stunThreshold: 5, duration: 420, speedMultiplier: 1.35 },
        ai: { attackRange: 30 }
    },
    'Starved': {
        speed: 1.15,
        size: 6,
        m1: { cooldown: 60, windup: 30, duration: 10, damage: 15, hitboxWidth: 20, hitboxDepth: 20, hitboxType: 'starved_m1', sfx: 'm1' },
        abilities: {
            lunge: { //wso copy dashslop lowk
                cooldown: 540,
                windup: 10,
                activeDuration: 24,
                speedMultiplier: 3.2,
                damage: 35,
                hitboxWidth: 30,
                hitboxDepth: 30,
                knockback: 20,
                sfx: 'bomb_throw'
            },
            snare: {
                cooldown: 390,
                range: 70,
                projectileSpeed: 4.75,
                rootDuration: 45,
                damage: 5,
                sfx: 'grapple'
            }
        },
        ai: { attackRange: 30 }
    }
};
