export const MapVariables = {
    'Open Field': {
        jumpPadCount: 2,
        padBoost: 2.2,
        padCooldown: 60,
        hazardNote: 'Orange zones flash, then slow you to 70% speed and make noise.',
        hazard: { warnTicks: 90, activeTicks: 90, recoveryTicks: 180, slow: 0.7 },
        sfx: { jumpPad: 'jump_pad', blockSink: 'block_sink', zap: 'block_sink' }
    },
    'Box Arena': {
        jumpPadCount: 4,
        padBoost: 2.2,
        padCooldown: 60,
        hazardNote: 'No timed hazard. Jump pads launch you into the air.',
        sfx: { jumpPad: 'jump_pad', blockSink: 'block_sink' }
    },
    'Maze Mania': {
        jumpPadCount: 4,
        padBoost: 2.2,
        padCooldown: 180,
        hazardNote: 'Steel gates slide across the paths. They block survivors, but the killer walks through.',
        sfx: { jumpPad: 'jump_pad', blockSink: 'block_sink' }
    },
    'Redline Facility': {
        jumpPadCount: 3,
        padBoost: 2.2,
        padCooldown: 60,
        hazardNote: 'Security shutters drop and block the path for a few seconds. A red light warns you first.',
        securityDoors: {
            warnTicks: 120,       // red light flashes before the shutter drops
            transitionTicks: 25,  // open <-> closed travel time
            closedTicks: 210,
            openTicks: 240
        },
        sfx: { jumpPad: 'jump_pad', blockSink: 'block_sink', doorWarn: 'block_sink' }
    },
    'Crusher Hall': {
        jumpPadCount: 2,
        padBoost: 2.2,
        padCooldown: 60,
        hazardNote: 'Metal crushers rise from the floor and hit you for 15 damage. A red flash warns you first.',
        crusher: {
            size: 14,
            period: 280,        // total cycle length in ticks (~4.7s)
            riseTicks: 20,
            raisedTicks: 90,
            warnTicks: 60,
            sinkTicks: 20,
            damage: 15,
            knockUp: 4
        },
        sfx: { jumpPad: 'jump_pad', blockSink: 'block_sink', slam: 'block_sink' }
    }
};

// Plain description of what the map hazard does, shown in menus and the HUD.
export function getHazardNote(mapName) {
    const cfg = MapVariables[mapName] || MapVariables['Open Field'];
    return cfg.hazardNote || '';
}
