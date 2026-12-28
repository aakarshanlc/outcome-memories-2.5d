import menuTrack from '../assets/music/menu1.mp3';
import tripwireTrack from '../assets/music/Tripwirechase.mp3';
import x2011Track from '../assets/music/2011Xchase.mp3';
import tailsLmsTrack from '../assets/music/Tailslms.mp3';
import knucklesLmsTrack from '../assets/music/Knuckleslms.mp3';
import defaultLmsTrack from '../assets/music/Eternal Hope, Eternal Fight.mp3';

const sfxModules = import.meta.glob('../assets/sfx/**/*.mp3', { eager: true, query: '?url', import: 'default' });

// Characters whose own sound pack is missing an action reuse the closest
// existing sound, so no ability fires in silence.
const SFX_ALIASES = {
    'Starved:m1': ['2011X', 'killer_m1'],
    'Starved:m1_hit': ['2011X', 'killer_m1_hit'],
    'Starved:bomb_throw': ['Tripwire', 'bomb_throw'],
    'Starved:grapple': ['Tripwire', 'grapple'],
    'Tripwire:m1': ['2011X', 'killer_m1'],
    'Tripwire:m1_hit': ['2011X', 'killer_m1_hit'],
    'Tripwire:bomb_explode': ['Map', 'block_sink'],
    'Blaze:firewall': ['Sonic', 'dash'],
    'Blaze:sol_flame': ['Sonic', 'dash'],
    'Cream:dash': ['Sonic', 'dash'],
    'Cream:heal': ['Tails', 'fly']
};

export class AudioManager {
    constructor() {
        this.musicVolume = 0.5;
        this.sfxVolume = 0.8;
        this.currentTrack = null;
        this.audioElement = new Audio();
        this.audioElement.loop = true;
        this.hasInteracted = false;

        this.tracks = {
            menu: menuTrack,
            Tripwire: tripwireTrack,
            '2011X': x2011Track,
            Starved: x2011Track, // no Starved chase track yet: share 2011X's
            Tails_lms: tailsLmsTrack,
            Knuckles_lms: knucklesLmsTrack,
            default_lms: defaultLmsTrack
        };

        this.sfxLibrary = {};
        this.sfxCooldowns = {};
        this.sfxPools = {};
        this.sfxLastPick = {};

        for (const path in sfxModules) {
            const url = sfxModules[path];
            const cleanPath = path.replace('../assets/sfx/', '').replace('.mp3', '');
            const parts = cleanPath.split('/');

            if (parts.length === 2) {
                const charName = parts[0];
                let actionName = parts[1];

                if (actionName.includes('_')) {
                    const actionParts = actionName.split('_');
                    if (!isNaN(actionParts[actionParts.length - 1])) {
                        actionParts.pop();
                        actionName = actionParts.join('_');
                    }
                }

                if (!this.sfxLibrary[charName]) this.sfxLibrary[charName] = {};
                if (!this.sfxLibrary[charName][actionName]) this.sfxLibrary[charName][actionName] = [];
                this.sfxLibrary[charName][actionName].push(url);

                // Pre-create one pooled element per file so the browser fetches it
                // up front and the first play has no decode/latency hitch.
                if (!this.sfxPools[url]) this.sfxPools[url] = [new Audio(url)];
            }
        }

        this.load();
        this.applyVolume();
    }

    load() {
        const mVol = localStorage.getItem('om_music_vol');
        this.musicVolume = mVol !== null ? parseFloat(mVol) : 0.5;
        const sVol = localStorage.getItem('om_sfx_vol');
        this.sfxVolume = sVol !== null ? parseFloat(sVol) : 0.8;
    }

    save() {
        localStorage.setItem('om_music_vol', this.musicVolume);
        localStorage.setItem('om_sfx_vol', this.sfxVolume);
    }

    applyVolume() {
        this.audioElement.volume = this.musicVolume;
        const vid = document.getElementById('menu-video');
        if (vid) vid.volume = this.musicVolume;
    }

    playMusic(trackName) {
        const url = this.tracks[trackName];
        if (!url || this.currentTrack === trackName) return;

        this.audioElement.src = url;
        this.applyVolume();
        this.audioElement.play().catch(() => {});
        this.currentTrack = trackName;
    }

    stopMusic() {
        this.audioElement.pause();
        this.audioElement.currentTime = 0;
        this.currentTrack = null;
    }

    playSfx(charName, actionName) {
        if (!charName || !actionName) return;

        const cooldownKey = `${charName}_${actionName}`;
        const now = Date.now();
        if (this.sfxCooldowns[cooldownKey] && now - this.sfxCooldowns[cooldownKey] < 100) return;
        this.sfxCooldowns[cooldownKey] = now;

        let sounds = this.sfxLibrary[charName]?.[actionName];
        if (!sounds || sounds.length === 0) {
            const alias = SFX_ALIASES[`${charName}:${actionName}`];
            if (alias) sounds = this.sfxLibrary[alias[0]]?.[alias[1]];
        }
        if (sounds && sounds.length > 0) {
            let url = sounds[0];
            if (sounds.length > 1) {
                do {
                    url = sounds[Math.floor(Math.random() * sounds.length)];
                } while (url === this.sfxLastPick[cooldownKey]);
                this.sfxLastPick[cooldownKey] = url;
            }
            const sfx = this.acquireSfx(url);
            sfx.volume = this.sfxVolume;
            sfx.play().catch(() => {});
        }
    }

    // Reusing finished audio elements instead of cloneNode()-ing a fresh one per
    // shot keeps rapid-fire SFX from generating garbage-collection hitches.
    acquireSfx(url) {
        let pool = this.sfxPools[url];
        if (!pool) pool = this.sfxPools[url] = [];
        for (let i = 0; i < pool.length; i++) {
            if (pool[i].paused) { pool[i].currentTime = 0; return pool[i]; }
        }
        if (pool.length < 4) {
            const a = new Audio(url);
            pool.push(a);
            return a;
        }
        return pool[0];
    }
}
