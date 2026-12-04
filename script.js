/* =========================================================
   State, Persistence & Defaults
   ========================================================= */
const STORAGE_KEY = "swimGenPrefs_v2";

const state = {
    spice: "medium",
    targetDistance: 3000,
    baseTimeStr: "1:30",
    unit: "yd", // "yd" | "m"
    focus: "balanced", // balanced | endurance | speed | technique | openwater
    gear: {
        buoy: true,
        paddles: true,
        fins: true,
        board: true
    }
};

let currentWorkout = null;
let wakeLockSentinel = null;
let isDeckMode = false;

const QUOTES = [
    "\"The water is your friend... share the same spirit as the water, and it will help you move.\" — Alexander Popov",
    "\"Don't count the laps. Make the laps count.\" — Anonymous",
    "\"I try to make the good days great and take something positive from the days I'm not feeling good.\" — Katie Ledecky",
    "\"I don't worry about the end result. I worry about the process.\" — Caeleb Dressel",
    "\"We are what we repeatedly do. Excellence, then, is not an act, but a habit.\" — Aristotle",
    "\"Just keep swimming.\" — Dory",
    "\"Don't watch the clock; do what it does. Keep going.\" — Sam Levenson",
    "\"I'm not superstitious, but I am a little stitious.\" — Michael Scott",
    "\"Have fun, because that's what life is all about.\" — Ryan Lochte",
    "\"Success isn't final, failure isn't fatal, it's the courage to continue that counts.\" — Winston Churchill",
    "\"Smooth is fast. Fast is smooth.\" — Coaching Axiom",
    "\"You never regret a swim once you're out of the pool.\" — Every Swimmer Ever"
];

/* =========================================================
   Time, Pace Zones & Formatting Helpers
   ========================================================= */
function unitLabel(plural = true) {
    if (state.unit === "m") return "m";
    return plural ? "yds" : "yd";
}

function formatDistance(val) {
    return `${val.toLocaleString()} ${unitLabel(true)}`;
}

function parseTime(str) {
    const clean = (str || "").trim();
    if (!clean) return { valid: true, seconds: null };

    if (/^\d{1,2}:\d{2}$/.test(clean)) {
        const [m, s] = clean.split(":").map(Number);
        if (s >= 60) return { valid: false, seconds: null };
        const total = m * 60 + s;
        if (total < 40 || total > 300) return { valid: false, seconds: null };
        return { valid: true, seconds: total };
    }

    // Also allow pure seconds like "90"
    if (/^\d{2,3}$/.test(clean)) {
        const total = Number(clean);
        if (total >= 40 && total <= 300) return { valid: true, seconds: total };
    }

    return { valid: false, seconds: null };
}

function formatClock(totalSeconds) {
    const sec = Math.max(5, Math.round(totalSeconds));
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m === 0) return `:${s.toString().padStart(2, "0")}`;
    return `${m}:${s.toString().padStart(2, "0")}`;
}

function formatInputTime(totalSeconds) {
    const m = Math.floor(totalSeconds / 60);
    const s = totalSeconds % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
}

function roundUp5(sec) {
    return Math.ceil(sec / 5) * 5;
}

/**
 * Pace-zone interval calculator.
 * baseSec = swimmer's steady 100 Free swim time in seconds.
 */
function calcInterval(baseSec, dist, zone = "cruise") {
    if (zone === "usrpt") return "Rest :20";

    if (!baseSec) {
        const restMap = {
            easy: "Rest :15",
            cruise: "Rest :15",
            threshold: "Rest :10",
            stroke: "Rest :20",
            kick: "Rest :15",
            sprint: "Rest :30",
            broken: "Rest :10"
        };
        return restMap[zone] || "Rest :15";
    }

    const mult = dist / 100;
    let sendOff = 0;

    switch (zone) {
        case "threshold":
            sendOff = roundUp5((baseSec + 5) * mult);
            break;
        case "cruise":
            sendOff = roundUp5((baseSec + 10) * mult);
            break;
        case "easy":
            sendOff = roundUp5((baseSec + 15) * mult);
            break;
        case "stroke":
            sendOff = roundUp5((baseSec * 1.15 + 10) * mult);
            break;
        case "kick":
            sendOff = roundUp5((baseSec * 1.35 + 10) * mult);
            break;
        case "sprint":
            sendOff = roundUp5(baseSec * mult * 0.92 + Math.max(20, dist * 0.35));
            break;
        case "broken":
            return "Rest :10";
        default:
            sendOff = roundUp5((baseSec + 10) * mult);
    }

    return `@ ${formatClock(sendOff)}`;
}

function getMoodLabel(dist) {
    if (dist <= 1000) return "In-n-Out";
    if (dist <= 2000) return "Lunch Break";
    if (dist <= 3000) return "I have an hour";
    if (dist <= 4500) return "Long Session";
    return "Channel Prep / No Life";
}

function estimateMinutes(distance, baseSec, spice) {
    const effectiveBase = baseSec || 105; // ~1:45/100 default estimate
    const per100Buffer = spice === "mild" ? 14 : spice === "medium" ? 20 : 18;
    const swimSec = (distance / 100) * (effectiveBase + per100Buffer);
    const transitionSec = 150; // short breaks between 4 blocks
    return Math.max(15, Math.round((swimSec + transitionSec) / 60));
}

function allocateBudgets(target) {
    const cooldown = target <= 1500 ? 100 : target <= 3000 ? 200 : target <= 4500 ? 300 : 400;
    const warmup = Math.max(200, Math.min(800, Math.round((target * 0.16) / 100) * 100));
    const preset = Math.max(200, Math.min(1000, Math.round((target * 0.16) / 100) * 100));
    const main = Math.max(400, target - warmup - preset - cooldown);
    return { warmup, preset, main, cooldown };
}

/* =========================================================
   Procedural Template Library (4-Part Coached Engine)
   ========================================================= */
function hasGear(reqs = []) {
    return reqs.every(g => state.gear[g]);
}

function pickTemplate(pool, excludeId = null) {
    let eligible = pool.filter(t =>
        hasGear(t.requires) &&
        (!t.spices || t.spices.includes(state.spice))
    );

    // Fallback if strict spice filter had no gear-compatible match
    if (eligible.length === 0) {
        eligible = pool.filter(t => hasGear(t.requires));
    }

    // Prefer templates tagged for the selected focus
    if (state.focus !== "balanced") {
        const focusMatches = eligible.filter(t => t.focuses && t.focuses.includes(state.focus));
        if (focusMatches.length > 0) {
            eligible = focusMatches;
        }
    }

    // Avoid repeating the same template on reroll
    if (excludeId && eligible.length > 1) {
        const filtered = eligible.filter(t => t.id !== excludeId);
        if (filtered.length > 0) eligible = filtered;
    }

    return eligible[Math.floor(Math.random() * eligible.length)];
}

function line(text, interval, cue, dist) {
    return { text, interval, cue, dist, done: false };
}

/* ---------- WARMUP TEMPLATES ---------- */
const WARMUP_TEMPLATES = [
    {
        id: "wu-continuous-bilateral",
        title: "Relaxed Groove",
        requires: [],
        focuses: ["balanced", "endurance", "openwater"],
        build(budget, base) {
            return {
                lines: [
                    line(`${budget} Free Continuous`, "Easy", "Breathe 3/5 by 50; long, unhurried catch", budget)
                ]
            };
        }
    },
    {
        id: "wu-swim-pull",
        title: "Swim & Pull Opener",
        requires: ["buoy"],
        focuses: ["balanced", "endurance", "openwater"],
        build(budget, base) {
            const swim = Math.round((budget * 0.5) / 100) * 100;
            const pull = budget - swim;
            return {
                lines: [
                    line(`${swim} Free Easy`, "Easy", "Shake out shoulders, steady exhale", swim),
                    line(`${pull} Pull w/ Buoy`, "Easy", "High elbow catch, hips high", pull)
                ]
            };
        }
    },
    {
        id: "wu-100s-build",
        title: "Progressive 100s",
        requires: [],
        focuses: ["balanced", "speed", "endurance"],
        build(budget, base) {
            const reps = Math.max(2, Math.round(budget / 100));
            return {
                lines: [
                    line(`${reps} x 100 Free`, calcInterval(base, 100, "easy"), "Build effort from 60% to 75% across the set", reps * 100)
                ]
            };
        }
    },
    {
        id: "wu-skps",
        title: "Classic Swim / Kick / Pull",
        requires: ["buoy", "board"],
        focuses: ["balanced", "technique"],
        build(budget, base) {
            const part = Math.max(100, Math.floor(budget / 3 / 50) * 50);
            const first = budget - part * 2;
            return {
                lines: [
                    line(`${first} Free Swim`, "Easy", "Long streamline off every wall", first),
                    line(`${part} Kick w/ Board`, "Easy", "Steady tempo from the hips", part),
                    line(`${part} Pull w/ Buoy`, "Easy", "Bilateral breathing every 3 strokes", part)
                ]
            };
        }
    },
    {
        id: "wu-im-mix",
        title: "Stroke & IM Awakening",
        requires: [],
        spices: ["medium", "spicy"],
        focuses: ["balanced", "technique", "speed"],
        build(budget, base) {
            const free = Math.max(100, Math.round((budget * 0.5) / 100) * 100);
            const rem = budget - free;
            const reps = Math.max(1, Math.round(rem / 100));
            return {
                lines: [
                    line(`${free} Free Easy`, "Easy", "Relaxed stroke length", free),
                    line(`${reps} x 100 IM (Drill / Swim by 25)`, calcInterval(base, 100, "stroke"), "Smooth transitions on every turn", reps * 100)
                ]
            };
        }
    },
    {
        id: "wu-ow-sighting",
        title: "Open-Water Sighting Opener",
        requires: [],
        focuses: ["openwater", "endurance"],
        build(budget, base) {
            const half = Math.round((budget / 2) / 50) * 50;
            const rest = budget - half;
            return {
                lines: [
                    line(`${half} Free Easy`, "Easy", "Settle into rhythmic bilateral breathing", half),
                    line(`${rest} Free w/ Sighting`, "Easy", "Alligator-eye sight 2x per length without dropping hips", rest)
                ]
            };
        }
    },
    {
        id: "wu-fins-glide",
        title: "Fins Streamline Warmup",
        requires: ["fins"],
        focuses: ["balanced", "speed", "technique"],
        build(budget, base) {
            const swim = Math.max(100, Math.round((budget * 0.5) / 100) * 100);
            const rem = budget - swim;
            const reps = Math.max(2, Math.round(rem / 50));
            return {
                lines: [
                    line(`${swim} Free Easy (No Fins)`, "Easy", "Find your water feel first", swim),
                    line(`${reps} x 50 w/ Fins (25 Kick / 25 Swim)`, calcInterval(base, 50, "easy"), "Tight streamlines, 4 dolphin kicks off each wall", reps * 50)
                ]
            };
        }
    }
];

/* ---------- PRE-SET TEMPLATES ---------- */
const PRESET_TEMPLATES = [
    {
        id: "pre-drills-50s",
        title: "Catch Mechanics Primer",
        requires: [],
        focuses: ["balanced", "technique", "endurance"],
        build(budget, base) {
            const reps = Math.max(4, Math.round(budget / 50));
            return {
                lines: [
                    line(`${reps} x 50 Free Drill / Swim by 25`, calcInterval(base, 50, "easy"), "Rotate: Catch-Up, Fingertip Drag, Fist Drill, 6-Kick Switch", reps * 50)
                ]
            };
        }
    },
    {
        id: "pre-descend-50s",
        title: "Heart-Rate Primer",
        requires: [],
        focuses: ["balanced", "speed"],
        build(budget, base) {
            const reps = Math.max(4, Math.round(budget / 50));
            const groupSize = reps >= 8 ? 4 : reps;
            return {
                lines: [
                    line(`${reps} x 50 Free (Descend 1–${groupSize})`, calcInterval(base, 50, "cruise"), "Start smooth, finish #4 at crisp race tempo", reps * 50)
                ]
            };
        }
    },
    {
        id: "pre-pull-paddles",
        title: "Pull & Paddle Catch Builder",
        requires: ["buoy", "paddles"],
        focuses: ["balanced", "endurance", "openwater"],
        build(budget, base) {
            const reps = Math.max(2, Math.round(budget / 100));
            return {
                lines: [
                    line(`${reps} x 100 Pull w/ Buoy & Paddles`, calcInterval(base, 100, "cruise"), "Keep wrists neutral; pull straight back past the hip", reps * 100)
                ]
            };
        }
    },
    {
        id: "pre-buoy-breath",
        title: "Bilateral Breathing Pull",
        requires: ["buoy"],
        focuses: ["balanced", "endurance", "openwater"],
        build(budget, base) {
            const reps = Math.max(2, Math.round(budget / 100));
            return {
                lines: [
                    line(`${reps} x 100 Pull w/ Buoy`, calcInterval(base, 100, "easy"), "Breathing pattern 3/5/3/5 by 25 — stay calm on the 5s", reps * 100)
                ]
            };
        }
    },
    {
        id: "pre-kick-swim-75",
        title: "Kick-to-Swim Activation",
        requires: [],
        focuses: ["balanced", "technique", "speed"],
        build(budget, base) {
            const reps = Math.max(3, Math.round(budget / 75));
            return {
                lines: [
                    line(`${reps} x 75 (25 Streamline Kick / 50 Build Swim)`, calcInterval(base, 75, "easy"), "Carry your kick rhythm directly into the swim", reps * 75)
                ]
            };
        }
    },
    {
        id: "pre-board-kick",
        title: "Kick Engine Activation",
        requires: ["board"],
        focuses: ["balanced", "speed", "technique"],
        build(budget, base) {
            const reps = Math.max(4, Math.round(budget / 50));
            return {
                lines: [
                    line(`${reps} x 50 Kick w/ Board`, calcInterval(base, 50, "kick"), "Odd: steady aerobic · Even: fast last 25", reps * 50)
                ]
            };
        }
    },
    {
        id: "pre-fins-breakouts",
        title: "Underwater & Breakout Speed",
        requires: ["fins"],
        spices: ["medium", "spicy"],
        focuses: ["speed", "technique", "balanced"],
        build(budget, base) {
            const reps = Math.max(4, Math.round(budget / 50));
            return {
                lines: [
                    line(`${reps} x 50 w/ Fins (Fast Breakout to Mid-Pool)`, calcInterval(base, 50, "sprint"), "Explosive dolphin kicks off the wall, easy last 25", reps * 50)
                ]
            };
        }
    },
    {
        id: "pre-stroke-75s",
        title: "IM Stroke Prep",
        requires: [],
        spices: ["medium", "spicy"],
        focuses: ["technique", "balanced"],
        build(budget, base) {
            const reps = Math.max(3, Math.round(budget / 75));
            return {
                lines: [
                    line(`${reps} x 75 IM Order (25 Drill / 25 Swim / 25 Free)`, calcInterval(base, 75, "stroke"), "Cycle through Fly, Back, and Breaststroke", reps * 75)
                ]
            };
        }
    },
    {
        id: "pre-ow-tarzan",
        title: "Open-Water Sighting & Turns",
        requires: [],
        focuses: ["openwater"],
        build(budget, base) {
            const reps = Math.max(4, Math.round(budget / 50));
            return {
                lines: [
                    line(`${reps} x 50 (15m Head-Up Tarzan / Finish Smooth Free)`, calcInterval(base, 50, "cruise"), "Quick high-turnover cadence during head-up sighting", reps * 50)
                ]
            };
        }
    },
    {
        id: "pre-scull-feel",
        title: "Front Scull & DPS",
        requires: [],
        focuses: ["technique", "balanced"],
        build(budget, base) {
            const reps = Math.max(4, Math.round(budget / 50));
            return {
                lines: [
                    line(`${reps} x 50 (25 Front Scull / 25 Long Free)`, calcInterval(base, 50, "easy"), "Feel pressure on palms & forearms; minimize stroke count", reps * 50)
                ]
            };
        }
    }
];

/* ---------- MAIN SET TEMPLATES ---------- */
function buildPyramidSteps(budget) {
    // Choose cleanest symmetric pyramid peak for the given budget
    if (budget <= 700) return [50, 100, 200, 100, 50]; // 500
    if (budget <= 1100) return [100, 200, 300, 200, 100]; // 900
    if (budget <= 1400) return [100, 200, 300, 300, 200, 100]; // 1200
    if (budget <= 2100) return [100, 200, 300, 400, 300, 200, 100]; // 1600
    if (budget <= 3000) return [100, 200, 300, 400, 500, 400, 300, 200, 100]; // 2500
    return [100, 200, 300, 400, 500, 600, 500, 400, 300, 200, 100]; // 3600
}

const MAIN_TEMPLATES = [
    /* --- MILD (FREESTYLE FOCUS) --- */
    {
        id: "main-mild-cruise-200s",
        title: "Aerobic Cruise 200s",
        spices: ["mild"],
        requires: [],
        focuses: ["balanced", "endurance", "openwater"],
        build(budget, base) {
            const repDist = budget >= 1000 ? 200 : 100;
            const reps = Math.max(3, Math.round(budget / repDist));
            return {
                lines: [
                    line(`${reps} x ${repDist} Free Cruise`, calcInterval(base, repDist, "cruise"), "Hold metronome splits — aim for identical times from #1 to the finish", reps * repDist)
                ]
            };
        }
    },
    {
        id: "main-mild-pyramid",
        title: "Freestyle Pyramid",
        spices: ["mild", "medium"],
        requires: [],
        focuses: ["balanced", "endurance"],
        build(budget, base) {
            const steps = buildPyramidSteps(budget);
            const pyrDist = steps.reduce((a, b) => a + b, 0);
            const lines = [
                line(`Pyramid Free: ${steps.join(" · ")}`, `${calcInterval(base, 100, "cruise")} /100`, "Build smoothly up the pyramid; negative-split the way back down", pyrDist)
            ];
            const rem = budget - pyrDist;
            if (rem >= 200) {
                const finReps = Math.round(rem / 100);
                lines.push(line(`${finReps} x 100 Free Strong Finish`, calcInterval(base, 100, "threshold"), "Fastest 100s of the day with crisp turns", finReps * 100));
            }
            return { lines };
        }
    },
    {
        id: "main-mild-swim-pull-rounds",
        title: "Swim / Pull Rhythm Rounds",
        spices: ["mild"],
        requires: ["buoy"],
        focuses: ["balanced", "endurance", "openwater"],
        build(budget, base) {
            const block = budget >= 1500 ? 500 : 300;
            const rounds = Math.max(1, Math.round(budget / block));
            if (block === 500) {
                return {
                    lines: [
                        line(`${rounds} Rounds of:`, "Continuous flow", "Rest :20 between rounds", 0),
                        line(`  • 200 Free Cruise`, calcInterval(base, 200, "cruise"), "Relaxed aerobic pace", rounds * 200),
                        line(`  • 200 Pull w/ Buoy`, calcInterval(base, 200, "easy"), "Long reach, breathe every 3", rounds * 200),
                        line(`  • 100 Free Strong`, calcInterval(base, 100, "threshold"), "Pick up tempo on the final 100", rounds * 100)
                    ]
                };
            }
            return {
                lines: [
                    line(`${rounds} Rounds of:`, "Continuous flow", "Rest :15 between rounds", 0),
                    line(`  • 150 Free Cruise`, calcInterval(base, 150, "cruise"), "Smooth rhythmic breathing", rounds * 150),
                    line(`  • 150 Pull w/ Buoy`, calcInterval(base, 150, "easy"), "Anchor the catch early", rounds * 150)
                ]
            };
        }
    },
    {
        id: "main-mild-desc-ladder",
        title: "Descending Distance Ladder",
        spices: ["mild", "medium"],
        requires: [],
        focuses: ["balanced", "endurance", "speed"],
        build(budget, base) {
            const useBig = budget >= 1800;
            const roundDist = useBig ? 1000 : 600;
            const rounds = Math.max(1, Math.round(budget / roundDist));
            if (useBig) {
                return {
                    lines: [
                        line(`${rounds} Round${rounds > 1 ? "s" : ""} — Get Faster as Distance Drops:`, "Rest :30 / round", "Shift gears down each rung", 0),
                        line(`  • 1 x 400 Free Cruise`, calcInterval(base, 400, "cruise"), "Settle into steady rhythm", rounds * 400),
                        line(`  • 1 x 300 Free Moderate`, calcInterval(base, 300, "cruise"), "Faster per-100 pace than the 400", rounds * 300),
                        line(`  • 1 x 200 Free Strong`, calcInterval(base, 200, "threshold"), "Strong kick on the back half", rounds * 200),
                        line(`  • 1 x 100 Free Fast`, calcInterval(base, 100, "threshold"), "Best effort of the round", rounds * 100)
                    ]
                };
            }
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} — Get Faster as Distance Drops:`, "Rest :20 / round", "Drop per-100 pace on every swim", 0),
                    line(`  • 1 x 300 Free Cruise`, calcInterval(base, 300, "cruise"), "Relaxed aerobic pace", rounds * 300),
                    line(`  • 1 x 200 Free Strong`, calcInterval(base, 200, "threshold"), "Build through the middle 100", rounds * 200),
                    line(`  • 1 x 100 Free Fast`, calcInterval(base, 100, "threshold"), "Fast turns, strong finish", rounds * 100)
                ]
            };
        }
    },
    {
        id: "main-mild-neg-split-blocks",
        title: "Negative-Split Distance Blocks",
        spices: ["mild"],
        requires: [],
        focuses: ["endurance", "openwater", "balanced"],
        build(budget, base) {
            const repDist = budget >= 2400 ? 400 : budget >= 1200 ? 300 : 200;
            const reps = Math.max(2, Math.round(budget / repDist));
            return {
                lines: [
                    line(`${reps} x ${repDist} Free (Negative Split)`, calcInterval(base, repDist, "cruise"), "Swim the second half 2–4 seconds faster than the first half", reps * repDist)
                ]
            };
        }
    },
    {
        id: "main-mild-paddle-strength",
        title: "Paddle & Buoy Aerobic Strength",
        spices: ["mild", "medium"],
        requires: ["buoy", "paddles"],
        focuses: ["endurance", "openwater", "balanced"],
        build(budget, base) {
            const block = 500;
            const rounds = Math.max(1, Math.round(budget / block));
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} of:`, "Rest :20 / round", "Build upper-body endurance without rushing turnover", 0),
                    line(`  • 300 Pull w/ Buoy & Paddles`, calcInterval(base, 300, "cruise"), "Long, powerful catch; keep shoulders relaxed", rounds * 300),
                    line(`  • 2 x 100 Free Swim (No Gear)`, calcInterval(base, 100, "threshold"), "Enjoy the light, snappy feel after taking paddles off", rounds * 200)
                ]
            };
        }
    },
    {
        id: "main-mild-ow-surge",
        title: "Open-Water Cruise & Buoy Surges",
        spices: ["mild", "medium"],
        requires: [],
        focuses: ["openwater", "endurance"],
        build(budget, base) {
            const block = budget >= 1500 ? 500 : 300;
            const rounds = Math.max(1, Math.round(budget / block));
            if (block === 500) {
                return {
                    lines: [
                        line(`${rounds} Round${rounds > 1 ? "s" : ""} — Open-Water Pack Simulation:`, "Rest :20 / round", "Sight 2x per length on the cruise", 0),
                        line(`  • 300 Free Sighting Cruise`, calcInterval(base, 300, "cruise"), "Steady bilateral breathing + clean sightings", rounds * 300),
                        line(`  • 2 x 50 Buoy-Turn Surge`, calcInterval(base, 50, "threshold"), "Fast 10-stroke acceleration off each wall", rounds * 100),
                        line(`  • 100 Free Active Recovery`, calcInterval(base, 100, "easy"), "Control your breathing while moving", rounds * 100)
                    ]
                };
            }
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} — Sight & Surge:`, "Rest :15 / round", "Practice holding line & changing pace", 0),
                    line(`  • 200 Free Sighting Cruise`, calcInterval(base, 200, "cruise"), "Sight every 6–8 strokes", rounds * 200),
                    line(`  • 2 x 50 Surge Free`, calcInterval(base, 50, "threshold"), "Accelerate out of every turn", rounds * 100)
                ]
            };
        }
    },
    {
        id: "main-mild-speed-50s",
        title: "Freestyle Speed & Cruise Mix",
        spices: ["mild"],
        requires: [],
        focuses: ["speed"],
        build(budget, base) {
            const block = 400;
            const rounds = Math.max(1, Math.round(budget / block));
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} of:`, "Rest :20 / round", "Crisp speed without losing stroke length", 0),
                    line(`  • 4 x 50 Free Fast`, calcInterval(base, 50, "sprint"), "90% effort with full recovery", rounds * 200),
                    line(`  • 200 Free Smooth Cruise`, calcInterval(base, 200, "easy"), "Flush legs and lock in long strokes", rounds * 200)
                ]
            };
        }
    },

    /* --- MEDIUM (DRILLS, IM & STROKES) --- */
    {
        id: "main-med-im-rounds",
        title: "IM & Freestyle Engine Rounds",
        spices: ["medium"],
        requires: [],
        focuses: ["balanced", "technique", "endurance"],
        build(budget, base) {
            const block = budget >= 1200 ? 400 : 300;
            const rounds = Math.max(2, Math.round(budget / block));
            if (block === 400) {
                return {
                    lines: [
                        line(`${rounds} Rounds of:`, "Rest :20 / round", "Balance stroke mechanics with aerobic free", 0),
                        line(`  • 1 x 100 IM`, calcInterval(base, 100, "stroke"), "Smooth legal turns on every transition", rounds * 100),
                        line(`  • 2 x 100 Free Cruise`, calcInterval(base, 100, "cruise"), "Hold consistent splits", rounds * 200),
                        line(`  • 2 x 50 Choice Stroke Strong`, calcInterval(base, 50, "stroke"), "Pick Back, Breast, or Fly and hold form", rounds * 100)
                    ]
                };
            }
            return {
                lines: [
                    line(`${rounds} Rounds of:`, "Rest :15 / round", "Mix stroke rhythm with freestyle", 0),
                    line(`  • 1 x 100 IM`, calcInterval(base, 100, "stroke"), "Clean strokes, controlled breath", rounds * 100),
                    line(`  • 2 x 100 Free`, calcInterval(base, 100, "cruise"), "Descend #1 to #2", rounds * 200)
                ]
            };
        }
    },
    {
        id: "main-med-combo-200s",
        title: "Stroke / Free Combo 200s",
        spices: ["medium"],
        requires: [],
        focuses: ["balanced", "technique", "endurance"],
        build(budget, base) {
            const reps = Math.max(3, Math.round(budget / 200));
            return {
                lines: [
                    line(`${reps} x 200 Combo (50 Non-Free / 150 Free)`, calcInterval(base, 200, "stroke"), "Rotate your opening 50 across Back, Breast, and Fly; cruise the 150 Free", reps * 200)
                ]
            };
        }
    },
    {
        id: "main-med-golf-100s",
        title: "SWOLF / Stroke-Count Golf Set",
        spices: ["medium", "mild"],
        requires: [],
        focuses: ["technique", "balanced"],
        build(budget, base) {
            const reps = Math.max(5, Math.round(budget / 100));
            return {
                lines: [
                    line(`${reps} x 100 Free Golf`, calcInterval(base, 100, "cruise"), "Score = time (sec) + strokes per length. Try to lower your score each rep without sacrificing speed", reps * 100)
                ]
            };
        }
    },
    {
        id: "main-med-fins-rhythm",
        title: "Fins Speed & Tempo Contrast",
        spices: ["medium", "spicy"],
        requires: ["fins"],
        focuses: ["speed", "balanced", "technique"],
        build(budget, base) {
            const block = 400;
            const rounds = Math.max(1, Math.round(budget / block));
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} of:`, "Rest :25 / round", "Transfer fast-fins body position to bare-foot swimming", 0),
                    line(`  • 4 x 50 Fast Free / Stroke w/ Fins`, calcInterval(base, 50, "sprint"), "High hips, rapid kick, fast turns", rounds * 200),
                    line(`  • 1 x 200 Smooth Free (Fins Off)`, calcInterval(base, 200, "cruise"), "Hold the exact same body line without fins", rounds * 200)
                ]
            };
        }
    },
    {
        id: "main-med-broken-200im",
        title: "Broken IM + Free Negative Splits",
        spices: ["medium"],
        requires: [],
        focuses: ["technique", "speed", "balanced"],
        build(budget, base) {
            const block = 400;
            const rounds = Math.max(2, Math.round(budget / block));
            return {
                lines: [
                    line(`${rounds} Rounds of:`, "Rest :20 / round", "Sharp technique on the 50s, aerobic control on the 200", 0),
                    line(`  • 4 x 50 IM Order (Fly / Back / Breast / Free)`, calcInterval(base, 50, "stroke"), "Hit each 50 with crisp race technique", rounds * 200),
                    line(`  • 1 x 200 Free (Negative Split)`, calcInterval(base, 200, "cruise"), "Smooth first 100, strong second 100", rounds * 200)
                ]
            };
        }
    },
    {
        id: "main-med-im-pyramid",
        title: "Stroke-Mix Ladder",
        spices: ["medium"],
        requires: [],
        focuses: ["technique", "endurance"],
        build(budget, base) {
            const block = budget >= 1600 ? 800 : 400;
            const rounds = Math.max(1, Math.round(budget / block));
            if (block === 800) {
                return {
                    lines: [
                        line(`${rounds} Round${rounds > 1 ? "s" : ""} of:`, "Rest :30 / round", "Build versatility across all four strokes", 0),
                        line(`  • 2 x 50 Fly (or 25 Fly / 25 Free)`, calcInterval(base, 50, "stroke"), "Low breath, strong two-beat kick", rounds * 100),
                        line(`  • 2 x 100 Backstroke`, calcInterval(base, 100, "stroke"), "Steady head, count strokes from the flags", rounds * 200),
                        line(`  • 2 x 100 Breaststroke`, calcInterval(base, 100, "stroke"), "Snap the kick, hold a brief streamline glide", rounds * 200),
                        line(`  • 1 x 300 Freestyle Strong`, calcInterval(base, 300, "cruise"), "Open up the stride after stroke work", rounds * 300)
                    ]
                };
            }
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} of:`, "Rest :20 / round", "Touch every stroke cleanly", 0),
                    line(`  • 1 x 100 Backstroke`, calcInterval(base, 100, "stroke"), "Rotate hips, crisp walls", rounds * 100),
                    line(`  • 1 x 100 Breaststroke`, calcInterval(base, 100, "stroke"), "Long glide, high elbows", rounds * 100),
                    line(`  • 1 x 200 Freestyle`, calcInterval(base, 200, "cruise"), "Smooth negative split", rounds * 200)
                ]
            };
        }
    },

    /* --- SPICY (THRESHOLD, BROKEN SWIMS, USRPT, RACE PACE) --- */
    {
        id: "main-spicy-best-avg-100s",
        title: "Best-Average Threshold 100s",
        spices: ["spicy"],
        requires: [],
        focuses: ["balanced", "endurance", "openwater"],
        build(budget, base) {
            const totalReps = Math.max(5, Math.round(budget / 100));
            if (totalReps <= 12) {
                return {
                    lines: [
                        line(`${totalReps} x 100 Free (Best Average)`, calcInterval(base, 100, "threshold"), "Hold the fastest average time you can sustain from #1 to the last rep", totalReps * 100)
                    ]
                };
            }
            // Break large yardage into smart waves with active recovery
            const waveSize = totalReps >= 24 ? 10 : 8;
            const waves = Math.max(2, Math.floor(budget / ((waveSize + 1) * 100)));
            const workReps = Math.max(6, Math.round((budget - waves * 100) / waves / 100));
            return {
                lines: [
                    line(`${waves} Waves of:`, "Hold threshold pace", "Try to beat your wave-1 average on wave 2+", 0),
                    line(`  • ${workReps} x 100 Free Threshold`, calcInterval(base, 100, "threshold"), "Strict pace control; no dying on the final two reps", waves * workReps * 100),
                    line(`  • 1 x 100 Easy Active Recovery`, calcInterval(base, 100, "easy"), "Flush lactic acid before the next wave", waves * 100)
                ]
            };
        }
    },
    {
        id: "main-spicy-usrpt-50s",
        title: "True USRPT 50s (200 Race Pace)",
        spices: ["spicy"],
        requires: [],
        focuses: ["speed", "balanced"],
        build(budget, base) {
            const blockWork = budget >= 1600 ? 12 : Math.max(8, Math.round(budget / 50));
            if (budget < 1200) {
                return {
                    lines: [
                        line(`${blockWork} x 50 Best Stroke at 200 Race Pace`, calcInterval(base, 50, "usrpt"), "Strict :20 rest. Miss target pace once = skip 1 rep; miss twice = take 100 easy", blockWork * 50)
                    ]
                };
            }
            const rounds = Math.max(2, Math.round(budget / (blockWork * 50 + 200)));
            return {
                lines: [
                    line(`${rounds} Blocks of USRPT:`, "Strict :20 rest", "True race-pace neuromuscular training", 0),
                    line(`  • ${blockWork} x 50 at 200 Race Pace`, calcInterval(base, 50, "usrpt"), "Hit exact target split on every 50; skip a rep if you miss", rounds * blockWork * 50),
                    line(`  • 200 Easy Choice Recovery`, calcInterval(base, 200, "easy"), "Full reset before the next USRPT block", rounds * 200)
                ]
            };
        }
    },
    {
        id: "main-spicy-broken-500s",
        title: "Broken 500s (Threshold Speed)",
        spices: ["spicy"],
        requires: [],
        focuses: ["endurance", "openwater", "balanced"],
        build(budget, base) {
            const rounds = Math.max(1, Math.round(budget / 600));
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} — Broken 500:`, "Add splits, subtract :40", "Simulate a fast 500 with brief wall resets", 0),
                    line(`  • 5 x 100 Free Fast (Broken 500)`, calcInterval(base, 100, "broken"), "Strict :10 rest between each 100; go out controlled and hammer #4–#5", rounds * 500),
                    line(`  • 1 x 100 Easy Choice`, calcInterval(base, 100, "easy"), "Shake out arms and check your net 500 time", rounds * 100)
                ]
            };
        }
    },
    {
        id: "main-spicy-threshold-200s",
        title: "Descending Threshold 200s",
        spices: ["spicy"],
        requires: [],
        focuses: ["endurance", "balanced", "openwater"],
        build(budget, base) {
            const reps = Math.max(3, Math.round(budget / 200));
            const descGroup = Math.min(4, reps);
            return {
                lines: [
                    line(`${reps} x 200 Free (Descend 1–${descGroup}, Hold Fast)`, calcInterval(base, 200, "threshold"), `Drop 2 seconds per 200 through #${descGroup}, then hold that ceiling pace`, reps * 200)
                ]
            };
        }
    },
    {
        id: "main-spicy-lactate-rounds",
        title: "Sprint & Threshold Tolerance Rounds",
        spices: ["spicy"],
        requires: [],
        focuses: ["speed", "balanced"],
        build(budget, base) {
            const block = 400;
            const rounds = Math.max(2, Math.round(budget / block));
            return {
                lines: [
                    line(`${rounds} Rounds of:`, "Rest :30 / round", "Train speed under controlled fatigue", 0),
                    line(`  • 2 x 50 All-Out Sprint (Choice)`, calcInterval(base, 50, "sprint"), "Explosive start, max velocity through the flags", rounds * 100),
                    line(`  • 1 x 100 Easy Active Recovery`, calcInterval(base, 100, "easy"), "Long strokes, drop heart rate", rounds * 100),
                    line(`  • 1 x 200 Free Threshold`, calcInterval(base, 200, "threshold"), "Hold crisp form on tired legs", rounds * 200)
                ]
            };
        }
    },
    {
        id: "main-spicy-power-im",
        title: "Power IM & Fast Free",
        spices: ["spicy"],
        requires: [],
        focuses: ["technique", "balanced", "speed"],
        build(budget, base) {
            const block = 500;
            const rounds = Math.max(1, Math.round(budget / block));
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} of:`, "Rest :30 / round", "High-output IM conditioning", 0),
                    line(`  • 1 x 200 IM Strong`, calcInterval(base, 200, "stroke"), "Attack the back-to-breast turn and hold the free leg", rounds * 200),
                    line(`  • 4 x 50 Fast Free or Best Stroke`, calcInterval(base, 50, "sprint"), "Fast tempo, strong underwaters", rounds * 200),
                    line(`  • 1 x 100 Easy Choice`, calcInterval(base, 100, "easy"), "Reset before the next round", rounds * 100)
                ]
            };
        }
    },
    {
        id: "main-spicy-ow-race-sim",
        title: "Open-Water Race Pace & Surges",
        spices: ["spicy"],
        requires: [],
        focuses: ["openwater", "endurance"],
        build(budget, base) {
            const block = 600;
            const rounds = Math.max(1, Math.round(budget / block));
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} — Race Simulation:`, "Rest :25 / round", "Simulate breakaways and settling back into threshold", 0),
                    line(`  • 1 x 300 Free Race Pace w/ Sighting`, calcInterval(base, 300, "threshold"), "Sight 2x per length without breaking stroke rhythm", rounds * 300),
                    line(`  • 4 x 50 Breakaway Surge`, calcInterval(base, 50, "threshold"), "Fast first 15m off the wall, settle into strong cruise", rounds * 200),
                    line(`  • 1 x 100 Easy Recovery`, calcInterval(base, 100, "easy"), "Smooth bilateral breathing", rounds * 100)
                ]
            };
        }
    },
    {
        id: "main-spicy-paddle-threshold",
        title: "Pull/Paddle Threshold Crusher",
        spices: ["spicy"],
        requires: ["buoy", "paddles"],
        focuses: ["endurance", "openwater", "speed"],
        build(budget, base) {
            const block = budget >= 1400 ? 700 : 500;
            const rounds = Math.max(1, Math.round(budget / block));
            const pullDist = block === 700 ? 300 : 200;
            const freeReps = block === 700 ? 4 : 3;
            return {
                lines: [
                    line(`${rounds} Round${rounds > 1 ? "s" : ""} of:`, "Rest :25 / round", "Heavy pull strength straight into fast freestyle", 0),
                    line(`  • ${pullDist} Pull w/ Buoy & Paddles (Strong)`, calcInterval(base, pullDist, "threshold"), "High-elbow power, steady cadence", rounds * pullDist),
                    line(`  • ${freeReps} x 100 Free Threshold (No Gear)`, calcInterval(base, 100, "threshold"), "Convert that paddle power into fast, snappy turnover", rounds * freeReps * 100)
                ]
            };
        }
    }
];

/* ---------- COOLDOWN TEMPLATES ---------- */
const COOLDOWN_TEMPLATES = [
    {
        id: "cd-easy-choice",
        title: "Relaxed Flush",
        requires: [],
        build(budget) {
            return {
                lines: [
                    line(`${budget} Easy Choice`, "No clock", "Slow your heart rate; long, quiet strokes", budget)
                ]
            };
        }
    },
    {
        id: "cd-free-back",
        title: "Free / Double-Arm Back Mix",
        requires: [],
        build(budget) {
            if (budget <= 100) {
                return {
                    lines: [
                        line(`100 Easy (50 Free / 50 Double-Arm Back)`, "No clock", "Open up chest and shoulders", 100)
                    ]
                };
            }
            const half = Math.round((budget / 2) / 50) * 50;
            const rem = budget - half;
            return {
                lines: [
                    line(`${half} Easy Freestyle`, "No clock", "Silent hand entry, zero splash", half),
                    line(`${rem} Easy Backstroke / Double-Arm Back`, "No clock", "Stretch out lats and shoulders", rem)
                ]
            };
        }
    },
    {
        id: "cd-50s-decompress",
        title: "Decompression 50s",
        requires: [],
        build(budget) {
            const reps = Math.max(2, Math.round(budget / 50));
            return {
                lines: [
                    line(`${reps} x 50 Super Easy Choice`, "Rest :15", "Shake out arms at every wall; stretch long", reps * 50)
                ]
            };
        }
    },
    {
        id: "cd-pull-float",
        title: "Easy Pull & Back",
        requires: ["buoy"],
        build(budget) {
            if (budget <= 100) {
                return {
                    lines: [
                        line(`100 Easy Pull w/ Buoy`, "No clock", "Let your legs relax and trail effortlessly", 100)
                    ]
                };
            }
            const half = Math.round((budget / 2) / 50) * 50;
            const rem = budget - half;
            return {
                lines: [
                    line(`${half} Easy Pull w/ Buoy`, "No clock", "Rest tired legs while flushing arms", half),
                    line(`${rem} Easy Backstroke`, "No clock", "Deep breaths, relaxed kick", rem)
                ]
            };
        }
    }
];

/* =========================================================
   Workout Generation & Reroll Engine
   ========================================================= */
function buildSection(sectionKey, budget, baseSec, excludeId = null) {
    const pools = {
        warmup: { pool: WARMUP_TEMPLATES, label: "Warmup", segClass: "seg-warmup" },
        preset: { pool: PRESET_TEMPLATES, label: "Pre-Set", segClass: "seg-preset" },
        main: { pool: MAIN_TEMPLATES, label: "Main Set", segClass: "seg-main" },
        cooldown: { pool: COOLDOWN_TEMPLATES, label: "Cooldown", segClass: "seg-cooldown" }
    };

    const meta = pools[sectionKey];
    const tpl = pickTemplate(meta.pool, excludeId);
    const built = tpl.build(budget, baseSec);
    const dist = built.lines.reduce((sum, l) => sum + (l.dist || 0), 0);

    return {
        key: sectionKey,
        label: meta.label,
        segClass: meta.segClass,
        templateId: tpl.id,
        title: tpl.title,
        budget,
        dist,
        lines: built.lines
    };
}

function generateWorkout(scrollIntoView = true) {
    const parsed = parseTime(state.baseTimeStr);
    const errorEl = document.getElementById("pace-error");

    if (!parsed.valid) {
        errorEl.textContent = "Enter pace as MM:SS (e.g., 1:30 between 0:40 and 5:00), or leave blank for rest intervals.";
        errorEl.classList.remove("hidden");
        return;
    }
    errorEl.classList.add("hidden");

    const budgets = allocateBudgets(state.targetDistance);
    const baseSec = parsed.seconds;

    const sections = {
        warmup: buildSection("warmup", budgets.warmup, baseSec),
        preset: buildSection("preset", budgets.preset, baseSec),
        main: buildSection("main", budgets.main, baseSec),
        cooldown: buildSection("cooldown", budgets.cooldown, baseSec)
    };

    currentWorkout = {
        date: new Date().toLocaleDateString(),
        spice: state.spice,
        focus: state.focus,
        unit: state.unit,
        baseSec,
        baseTimeStr: baseSec ? formatInputTime(baseSec) : null,
        quote: QUOTES[Math.floor(Math.random() * QUOTES.length)],
        sections
    };

    renderWorkout();
    document.getElementById("workout-display").classList.remove("hidden");

    if (scrollIntoView && window.innerWidth <= 920) {
        document.getElementById("workout-display").scrollIntoView({ behavior: "smooth", block: "start" });
    }
}

function rerollSection(sectionKey) {
    if (!currentWorkout) return;
    const prev = currentWorkout.sections[sectionKey];
    currentWorkout.sections[sectionKey] = buildSection(
        sectionKey,
        prev.budget,
        currentWorkout.baseSec,
        prev.templateId
    );
    renderWorkout();
    showToast(`Swapped ${prev.label} block!`);
}

function getWorkoutTotals(workout) {
    const order = ["warmup", "preset", "main", "cooldown"];
    let totalDist = 0;
    let totalLines = 0;
    let doneLines = 0;

    order.forEach(k => {
        const sec = workout.sections[k];
        totalDist += sec.dist;
        sec.lines.forEach(l => {
            totalLines++;
            if (l.done) doneLines++;
        });
    });

    const estMins = estimateMinutes(totalDist, workout.baseSec, workout.spice);
    return { totalDist, totalLines, doneLines, estMins };
}

/* =========================================================
   Rendering
   ========================================================= */
function focusLabel(f) {
    const map = {
        balanced: "Balanced",
        endurance: "Endurance",
        speed: "Speed & Power",
        technique: "Technique / IM",
        openwater: "Open Water"
    };
    return map[f] || "Balanced";
}

function renderWorkout() {
    if (!currentWorkout) return;

    const { totalDist, totalLines, doneLines, estMins } = getWorkoutTotals(currentWorkout);

    // Badges & Header Summary
    document.getElementById("spice-badge").textContent = currentWorkout.spice.toUpperCase();
    document.getElementById("focus-badge").textContent = focusLabel(currentWorkout.focus);
    document.getElementById("progress-pill").textContent = `${doneLines} / ${totalLines} done`;
    document.getElementById("total-dist-badge").textContent = formatDistance(totalDist);
    document.getElementById("est-time-badge").textContent = `~${estMins} min`;
    document.getElementById("pace-summary-badge").textContent = currentWorkout.baseTimeStr
        ? `Base ${currentWorkout.baseTimeStr}/100`
        : "Rest Intervals";

    // Pool Deck Topbar Sync
    document.getElementById("deck-dist-readout").textContent = formatDistance(totalDist);
    document.getElementById("deck-progress-readout").textContent = `${doneLines}/${totalLines} done`;

    // Breakdown Bar & Legend
    const order = ["warmup", "preset", "main", "cooldown"];
    const barEl = document.getElementById("breakdown-bar");
    const legendEl = document.getElementById("breakdown-legend");
    barEl.innerHTML = "";
    legendEl.innerHTML = "";

    order.forEach(key => {
        const sec = currentWorkout.sections[key];
        const pct = totalDist > 0 ? Math.round((sec.dist / totalDist) * 100) : 0;

        const seg = document.createElement("div");
        seg.className = `breakdown-seg ${sec.segClass}`;
        seg.style.width = `${pct}%`;
        seg.title = `${sec.label}: ${formatDistance(sec.dist)} (${pct}%)`;
        barEl.appendChild(seg);

        const item = document.createElement("span");
        item.className = "legend-item";
        item.innerHTML = `<span class="legend-dot ${sec.segClass}"></span>${sec.label} ${pct}%`;
        legendEl.appendChild(item);
    });

    // Section Cards
    const sectionsEl = document.getElementById("workout-sections");
    sectionsEl.innerHTML = "";

    order.forEach(key => {
        const sec = currentWorkout.sections[key];
        const card = document.createElement("article");
        card.className = "section-card";

        const head = document.createElement("div");
        head.className = "section-card-head";
        head.innerHTML = `
            <div class="section-title-group">
                <span class="section-accent-bar ${sec.segClass}" aria-hidden="true"></span>
                <span class="section-label">${sec.label}</span>
                <span class="section-subtitle">${sec.title}</span>
            </div>
            <div class="section-right">
                <span class="section-dist-pill">${formatDistance(sec.dist)}</span>
                <button type="button" class="reroll-btn" data-reroll="${key}" aria-label="Reroll ${sec.label}">↻ Reroll</button>
            </div>
        `;

        const ul = document.createElement("ul");
        ul.className = "section-lines";

        sec.lines.forEach((item, idx) => {
            const li = document.createElement("li");
            li.className = `set-line${item.done ? " done" : ""}`;
            li.setAttribute("role", "checkbox");
            li.setAttribute("aria-checked", String(item.done));
            li.setAttribute("tabindex", "0");

            const toggleDone = () => {
                item.done = !item.done;
                renderWorkout();
            };

            li.addEventListener("click", toggleDone);
            li.addEventListener("keydown", e => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    toggleDone();
                }
            });

            li.innerHTML = `
                <span class="set-check" aria-hidden="true">✓</span>
                <div class="set-body">
                    <div class="set-top-row">
                        <span class="set-main-text"></span>
                        <span class="interval-badge"></span>
                    </div>
                    <div class="set-cue"></div>
                </div>
            `;

            li.querySelector(".set-main-text").textContent = item.text;
            li.querySelector(".interval-badge").textContent = item.interval;
            li.querySelector(".set-cue").textContent = item.cue;

            ul.appendChild(li);
        });

        card.appendChild(head);
        card.appendChild(ul);
        sectionsEl.appendChild(card);
    });

    // Attach reroll listeners
    sectionsEl.querySelectorAll(".reroll-btn").forEach(btn => {
        btn.addEventListener("click", () => rerollSection(btn.dataset.reroll));
    });

    // Footer quote
    document.getElementById("workout-quote").textContent = currentWorkout.quote;
}

/* =========================================================
   Copy Text & Ziploc-Ready Deck PDF Export
   ========================================================= */
function buildPlainTextWorkout() {
    if (!currentWorkout) return "";
    const { totalDist, estMins } = getWorkoutTotals(currentWorkout);
    const lines = [
        `SWIM PRACTICE — ${currentWorkout.date}`,
        `${currentWorkout.spice.toUpperCase()} | ${focusLabel(currentWorkout.focus)} | ${formatDistance(totalDist)} (~${estMins} min)`,
        currentWorkout.baseTimeStr ? `Base Pace: ${currentWorkout.baseTimeStr}/100` : `Intervals: Rest-based`,
        `========================================`
    ];

    ["warmup", "preset", "main", "cooldown"].forEach(key => {
        const sec = currentWorkout.sections[key];
        lines.push("");
        lines.push(`${sec.label.toUpperCase()} — ${sec.title} (${formatDistance(sec.dist)})`);
        sec.lines.forEach(l => {
            const check = l.done ? "[x]" : "[ ]";
            lines.push(`${check} ${l.text}   ${l.interval}`);
            if (l.cue) lines.push(`    -> ${l.cue}`);
        });
    });

    lines.push("");
    lines.push(`TOTAL: ${formatDistance(totalDist)}`);
    lines.push(currentWorkout.quote);
    return lines.join("\n");
}

async function copyWorkoutText() {
    if (!currentWorkout) return;
    const text = buildPlainTextWorkout();
    try {
        await navigator.clipboard.writeText(text);
        showToast("Workout copied to clipboard!");
    } catch {
        // Fallback for older browsers / local file permissions
        const ta = document.createElement("textarea");
        ta.value = text;
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        document.body.removeChild(ta);
        showToast("Workout copied to clipboard!");
    }
}

function downloadPDF() {
    if (!currentWorkout || !window.jspdf) return;
    const { jsPDF } = window.jspdf;
    const doc = new jsPDF({ unit: "pt", format: "letter" });
    const { totalDist, estMins } = getWorkoutTotals(currentWorkout);

    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 42;
    const contentW = pageW - margin * 2;

    // Header Banner (High-contrast navy for wet/Ziploc legibility)
    doc.setFillColor(11, 25, 44);
    doc.roundedRect(margin, 32, contentW, 70, 8, 8, "F");

    doc.setTextColor(255, 255, 255);
    doc.setFont("helvetica", "bold");
    doc.setFontSize(20);
    doc.text("SWIM DECK CARD", margin + 16, 62);

    doc.setFontSize(11);
    doc.setFont("helvetica", "normal");
    const subline = `${currentWorkout.date}  |  ${currentWorkout.spice.toUpperCase()}  |  ${focusLabel(currentWorkout.focus)}${currentWorkout.baseTimeStr ? `  |  Base ${currentWorkout.baseTimeStr}/100` : ""}`;
    doc.text(subline, margin + 16, 84);

    // Big Total Volume on right of banner
    doc.setFont("helvetica", "bold");
    doc.setFontSize(18);
    doc.text(formatDistance(totalDist), pageW - margin - 16, 62, { align: "right" });
    doc.setFontSize(11);
    doc.setFont("helvetica", "normal");
    doc.text(`Est. ~${estMins} min`, pageW - margin - 16, 84, { align: "right" });

    let y = 124;

    const checkPageBreak = (needed) => {
        if (y + needed > pageH - 64) {
            doc.addPage();
            y = 48;
        }
    };

    ["warmup", "preset", "main", "cooldown"].forEach(key => {
        const sec = currentWorkout.sections[key];
        checkPageBreak(70);

        // Section Header Bar
        doc.setFillColor(239, 246, 255);
        doc.setDrawColor(147, 197, 253);
        doc.roundedRect(margin, y, contentW, 26, 4, 4, "FD");

        doc.setTextColor(15, 23, 42);
        doc.setFont("helvetica", "bold");
        doc.setFontSize(12);
        doc.text(`${sec.label.toUpperCase()}  —  ${sec.title}`, margin + 10, y + 17);
        doc.text(formatDistance(sec.dist), pageW - margin - 10, y + 17, { align: "right" });
        y += 38;

        sec.lines.forEach(item => {
            const cleanText = item.text.replace(/•/g, "-").replace(/—/g, "-");
            const cleanCue = (item.cue || "").replace(/—/g, "-").replace(/·/g, "|");
            const mainWrapped = doc.splitTextToSize(cleanText, contentW - 135);
            const cueWrapped = cleanCue ? doc.splitTextToSize(cleanCue, contentW - 35) : [];
            const rowHeight = mainWrapped.length * 16 + cueWrapped.length * 13 + 12;

            checkPageBreak(rowHeight);

            // Printable Checkbox
            doc.setDrawColor(100, 116, 139);
            doc.rect(margin + 6, y - 10, 11, 11);

            // Set Text
            doc.setTextColor(11, 25, 44);
            doc.setFont("helvetica", "bold");
            doc.setFontSize(12.5);
            doc.text(mainWrapped, margin + 26, y);

            // Interval Right-Aligned
            doc.setFont("courier", "bold");
            doc.setFontSize(11.5);
            doc.setTextColor(29, 78, 216);
            doc.text(item.interval, pageW - margin - 8, y, { align: "right" });

            y += mainWrapped.length * 16;

            if (cueWrapped.length > 0) {
                doc.setFont("helvetica", "normal");
                doc.setFontSize(10);
                doc.setTextColor(71, 85, 105);
                doc.text(cueWrapped, margin + 26, y - 1);
                y += cueWrapped.length * 13;
            }
            y += 8;
        });

        y += 8;
    });

    // Footer Quote
    const safeQuote = currentWorkout.quote.replace(/—/g, "-");
    const quoteLines = doc.splitTextToSize(safeQuote, contentW);
    const footerY = Math.max(y + 10, pageH - 46);
    if (footerY < pageH - 18) {
        doc.setDrawColor(203, 213, 225);
        doc.line(margin, footerY - 12, pageW - margin, footerY - 12);
        doc.setFont("helvetica", "italic");
        doc.setFontSize(9.5);
        doc.setTextColor(71, 85, 105);
        doc.text(quoteLines, margin, footerY);
    }

    doc.save(`swim-practice-${totalDist}${state.unit}.pdf`);
    showToast("Deck PDF downloaded!");
}

/* =========================================================
   Pool Deck Mode & Screen Wake Lock API
   ========================================================= */
async function requestWakeLock() {
    const badge = document.getElementById("wake-badge");
    if (!("wakeLock" in navigator)) {
        badge.classList.add("hidden");
        return;
    }
    try {
        wakeLockSentinel = await navigator.wakeLock.request("screen");
        badge.classList.remove("hidden");
        wakeLockSentinel.addEventListener("release", () => {
            badge.classList.add("hidden");
        });
    } catch {
        badge.classList.add("hidden");
    }
}

async function releaseWakeLock() {
    if (wakeLockSentinel) {
        try {
            await wakeLockSentinel.release();
        } catch {
            // Ignore release errors
        }
        wakeLockSentinel = null;
    }
    document.getElementById("wake-badge").classList.add("hidden");
}

function setDeckMode(active) {
    isDeckMode = active;
    document.body.classList.toggle("deck-mode", active);
    document.getElementById("deck-topbar").classList.toggle("hidden", !active);

    if (active) {
        requestWakeLock();
        window.scrollTo({ top: 0, behavior: "smooth" });
        showToast("Pool Deck Mode ON — tap sets to check off");
    } else {
        releaseWakeLock();
    }
}

// Re-acquire Wake Lock if swimmer switches apps and returns while in Deck Mode
document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && isDeckMode) {
        requestWakeLock();
    }
});

/* =========================================================
   UI Sync, Preferences & Event Wiring
   ========================================================= */
let toastTimer = null;
function showToast(msg) {
    const el = document.getElementById("toast");
    el.textContent = msg;
    el.classList.add("show");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

function savePrefs() {
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch {
        // Ignore storage quota / privacy mode errors
    }
}

function loadPrefs() {
    try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const parsed = JSON.parse(raw);
        if (["mild", "medium", "spicy"].includes(parsed.spice)) state.spice = parsed.spice;
        if (parsed.targetDistance >= 1000 && parsed.targetDistance <= 6000) state.targetDistance = parsed.targetDistance;
        if (typeof parsed.baseTimeStr === "string") state.baseTimeStr = parsed.baseTimeStr;
        if (["yd", "m"].includes(parsed.unit)) state.unit = parsed.unit;
        if (["balanced", "endurance", "speed", "technique", "openwater"].includes(parsed.focus)) state.focus = parsed.focus;
        if (parsed.gear && typeof parsed.gear === "object") {
            state.gear = { ...state.gear, ...parsed.gear };
        }
    } catch {
        // Fallback to defaults
    }
}

function syncControlsUI() {
    // Theme attribute
    document.body.dataset.spice = state.spice;

    // Units
    document.querySelectorAll(".unit-btn").forEach(btn => {
        const active = btn.dataset.unit === state.unit;
        btn.classList.toggle("active", active);
        btn.setAttribute("aria-pressed", String(active));
    });

    // Spice cards
    document.querySelectorAll("#intensity-group .option-card").forEach(btn => {
        const selected = btn.dataset.value === state.spice;
        btn.classList.toggle("selected", selected);
        btn.setAttribute("aria-pressed", String(selected));
    });

    // Distance slider & live estimate
    const slider = document.getElementById("distance-slider");
    slider.value = state.targetDistance;
    const pct = ((state.targetDistance - 1000) / (6000 - 1000)) * 100;
    document.documentElement.style.setProperty("--slider-pct", `${pct}%`);

    document.getElementById("distance-value").textContent = formatDistance(state.targetDistance);
    document.getElementById("distance-mood").textContent = getMoodLabel(state.targetDistance);

    const parsed = parseTime(state.baseTimeStr);
    const estMins = estimateMinutes(state.targetDistance, parsed.valid ? parsed.seconds : null, state.spice);
    document.getElementById("time-estimate").textContent = `~${estMins} min`;

    // Base pace input
    const paceInput = document.getElementById("base-time");
    if (document.activeElement !== paceInput) {
        paceInput.value = state.baseTimeStr;
    }

    // Focus chips
    document.querySelectorAll("#focus-group .chip").forEach(btn => {
        const selected = btn.dataset.focus === state.focus;
        btn.classList.toggle("selected", selected);
        btn.setAttribute("aria-pressed", String(selected));
    });

    // Gear chips
    document.querySelectorAll("#gear-group .gear-chip").forEach(btn => {
        const selected = Boolean(state.gear[btn.dataset.gear]);
        btn.classList.toggle("selected", selected);
        btn.setAttribute("aria-pressed", String(selected));
    });
}

function stepPace(deltaSec) {
    const parsed = parseTime(state.baseTimeStr);
    let sec = parsed.valid && parsed.seconds ? parsed.seconds : 90;
    sec = Math.max(45, Math.min(240, sec + deltaSec));
    state.baseTimeStr = formatInputTime(sec);
    document.getElementById("base-time").value = state.baseTimeStr;
    document.getElementById("pace-error").classList.add("hidden");
    savePrefs();
    syncControlsUI();
}

function init() {
    loadPrefs();
    syncControlsUI();

    // Unit toggle
    document.querySelectorAll(".unit-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            state.unit = btn.dataset.unit;
            savePrefs();
            syncControlsUI();
            if (currentWorkout) {
                currentWorkout.unit = state.unit;
                renderWorkout();
            }
        });
    });

    // Spice selection
    document.querySelectorAll("#intensity-group .option-card").forEach(btn => {
        btn.addEventListener("click", () => {
            state.spice = btn.dataset.value;
            savePrefs();
            syncControlsUI();
        });
    });

    // Distance slider
    document.getElementById("distance-slider").addEventListener("input", e => {
        state.targetDistance = Number(e.target.value);
        savePrefs();
        syncControlsUI();
    });

    // Pace input & steppers
    const paceInput = document.getElementById("base-time");
    paceInput.addEventListener("input", e => {
        state.baseTimeStr = e.target.value;
        savePrefs();
        syncControlsUI();
    });
    paceInput.addEventListener("keydown", e => {
        if (e.key === "Enter") generateWorkout(true);
    });
    document.getElementById("pace-minus").addEventListener("click", () => stepPace(-5));
    document.getElementById("pace-plus").addEventListener("click", () => stepPace(5));
    document.getElementById("pace-clear").addEventListener("click", () => {
        state.baseTimeStr = "";
        paceInput.value = "";
        document.getElementById("pace-error").classList.add("hidden");
        savePrefs();
        syncControlsUI();
    });

    // Focus chips
    document.querySelectorAll("#focus-group .chip").forEach(btn => {
        btn.addEventListener("click", () => {
            state.focus = btn.dataset.focus;
            savePrefs();
            syncControlsUI();
        });
    });

    // Gear chips
    document.querySelectorAll("#gear-group .gear-chip").forEach(btn => {
        btn.addEventListener("click", () => {
            const g = btn.dataset.gear;
            state.gear[g] = !state.gear[g];
            savePrefs();
            syncControlsUI();
        });
    });

    // Primary & workout action buttons
    document.getElementById("generate-btn").addEventListener("click", () => generateWorkout(true));
    document.getElementById("deck-mode-btn").addEventListener("click", () => setDeckMode(true));
    document.getElementById("exit-deck-btn").addEventListener("click", () => setDeckMode(false));
    document.getElementById("copy-btn").addEventListener("click", copyWorkoutText);
    document.getElementById("pdf-btn").addEventListener("click", downloadPDF);

    // Auto-generate an initial practice on load so the right panel is immediately alive
    generateWorkout(false);
}

document.addEventListener("DOMContentLoaded", init);