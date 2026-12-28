export const SurvivorVariables = {
    'Sonic': {
        speed: 1.3,
        maxHealth: 90,
        size: 3,
        move: { accel: 0.34, decel: 0.14, turn: 0.5, knockbackResist: 0.05 },
        abilities: {
            dash: { cooldown: 360, duration: 26, multiplier: 2.3, windup: 9, endlag: 10, endlagStrength: 0.4, sfx: 'dash' },
            boom: { cooldown: 420, windup: 8, radius: 24, knockback: 20, slowDuration: 120, slowMult: 0.55, sfx: 'dash' }
        }
    },
    'Tails': {
        speed: 1.08,
        maxHealth: 85,
        size: 3,
        move: { accel: 0.27, decel: 0.19, turn: 0.42, knockbackResist: 0.05 },
        abilities: {
            gun: { cooldown: 420, stunDuration: 48, bonusStun: 102, projectileSpeed: 4.0, maxCharge: 96, endlag: 24, endlagStrength: 0.5, sfx: 'gun_fire' },
            fly: { cooldown: 420, maxCharges: 2, chargeCooldown: 36, boost: 1.5, duration: 26, multiplier: 1.25, sfx: 'fly' }
        }
    },
    'Knuckles': {
        speed: 1.02,
        maxHealth: 130,
        size: 3,
        move: { accel: 0.2, decel: 0.26, turn: 0.3, knockbackResist: 0.4 },
        abilities: {
            parry: { cooldown: 480, duration: 40, stunDuration: 70, speedBoostDuration: 80, speedBoostMult: 1.35, endlag: 24, endlagStrength: 0.4, parryRange: 42, sfx: 'parry' },
            punch: { cooldown: 780, windupDuration: 24, activeDuration: 10, multiplier: 2.4, stunDuration: 50, knockback: 17, hitboxWidth: 16, hitboxDepth: 16, sfx: 'punch' }
        }
    },
    'Gaster': {
        speed: 2,
        maxHealth: 80,
        size: 3,
        abilities: {
            blink: { cooldown: 240, windup: 30, distance: 48 }
        }
    },
    'Cream': {
        speed: 1.06,
        maxHealth: 80,
        size: 2,
        move: { accel: 0.27, decel: 0.2, turn: 0.42, knockbackResist: 0 },
        abilities: {
            heal: {
                cooldown: 1260,
                hitPenalty: 300,
                dmgCancelThreshold: 5,
                healPerTick: 3,
                comboHealPerTick: 5,
                tickInterval: 30,
                baseDuration: 180,
                maxDuration: 360,
                qteBonus: 60,
                healRadius: 18,
                cheeseSpeed: 2.6,
                cheeseSize: 1.2,
                cheeseFollowOffset: 8,
                cheeseCatchupDist: 36,
                sfx: 'heal',
                qteWindow: 54,
                qteGap: 60,
                qteZoneWidth: 0.3,
                maxQtes: 4,
                endlag: 120,
                endlagStrength: 0.5
            },
            dash: {
                cooldown: 420,
                duration: 36,
                knockback: 17,
                dmgReduction: 0.65,
                sfx: 'dash',
                endlag: 12,
                endlagStrength: 0.2
            }
        }
    },
    'Blaze': {
        speed: 1.04,
        maxHealth: 100,
        size: 3,
        move: { accel: 0.22, decel: 0.22, turn: 0.36, knockbackResist: 0.12 },
        abilities: {
            Firewall: {
                cooldown: 480,
                duration: 90,
                speedDebuff: 0.75,
                speedboost: 1.15,
                health: 30,
                hitboxWidth: 12,
                hitboxDepth: 12,
            },
            SolFlame: {
                cooldown: 660,
                speed: 1.6,
                range: 50,
                hitRadius: 9,
                knockback: 18,
                slowDuration: 120,
                slowMult: 0.55,
                color: 0xff6a00,
                sfx: 'sol_flame'
            }
        }
    }
};
