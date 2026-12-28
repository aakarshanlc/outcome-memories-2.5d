// Match-wide tuning. All values are in 60Hz simulation ticks unless noted.

export const MatchConfig = {
    secondsPerSurvivor: 30,
    minRoundSeconds: 60,
    prepTicks: 3 * 60,           // 3s preparation phase (2+ survivors)
    lmsTicks: 60 * 60,           // 50s last man standing phase
    ringTicks: 10 * 60,          // 10s ring phase
    escalationAt: 0.6,           // 60% of the timer elapsed -> hazards run faster
    hazardBoost: 1.35,           // hazard speed multiplier after escalation
    escapeRadius: 9.5,
    escapeInteractTicks: 60,     // 1s automatic fill inside the escape zone
    phase: {
        PREP: 'PREP',
        ROUND: 'ROUND',
        LMS: 'LMS',
        RING: 'RING',
        GAME_OVER: 'GAME_OVER'
    }
};

// Round length from the number of active survivors at match start.
export function calcRoundTicks(survivorCount) {
    const seconds = Math.max(MatchConfig.minRoundSeconds, survivorCount * MatchConfig.secondsPerSurvivor);
    return seconds * 60;
}
