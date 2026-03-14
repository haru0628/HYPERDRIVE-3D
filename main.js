/**
 * ============================================================
 * HYPERDRIVE 3D — Complete Driving Simulator
 * ============================================================
 * Architecture:
 *   - Three.js WebGL renderer with post-processing
 *   - Custom vehicle physics (weight transfer, tire grip, drift)
 *   - Procedural open-world city with traffic & pedestrians
 *   - Multiple camera modes
 *   - Day/night cycle + dynamic sky
 *   - HUD with canvas-drawn gauges
 * ============================================================
 */

"use strict";

/* ============================================================
   0. GLOBALS & CONFIG
   ============================================================ */

const CONFIG = {
    // Physics
    GRAVITY:            9.81,
    CAR_MASS:           1400,       // kg
    ENGINE_TORQUE:      380,        // Nm (peak)
    MAX_RPM:            7200,
    IDLE_RPM:           800,
    GEAR_RATIOS:        [3.5, 2.1, 1.45, 1.0, 0.75, 0.55],
    FINAL_DRIVE:        3.73,
    WHEEL_RADIUS:       0.33,       // m
    DRAG_COEFF:         0.33,
    FRONTAL_AREA:       2.2,        // m²
    AIR_DENSITY:        1.225,

    // Tire
    TIRE_GRIP_LONG:     1.1,
    TIRE_GRIP_LAT:      1.2,
    ROLLING_RESIST:     0.015,

    // Suspension
    SUSP_STIFFNESS:     28000,
    SUSP_DAMPING:       2800,
    SUSP_REST:          0.35,
    SUSP_TRAVEL:        0.12,

    // Steering
    MAX_STEER_ANGLE:    0.52,       // rad (~30°)
    STEER_SPEED:        3.0,
    STEER_RETURN:       4.0,

    // World
    CITY_SIZE:          400,
    BLOCK_SIZE:         50,
    ROAD_WIDTH:         14,
    NUM_BUILDINGS:      80,
    NUM_TRAFFIC:        18,
    NUM_PEDESTRIANS:    24,
    TRAFFIC_SPEED:      8,          // m/s

    // Rendering
    SHADOW_MAP_SIZE:    2048,
    FOG_NEAR:           80,
    FOG_FAR:            320,
    BLOOM_STRENGTH:     0.4,
    BLOOM_RADIUS:       0.5,
    BLOOM_THRESHOLD:    0.75,

    // Day/Night
    DAY_DURATION:       180,        // real seconds for full cycle
};

/* ============================================================
   1. STATE
   ============================================================ */

const STATE = {
    // Input
    keys: {},
    // Car physics state
    car: {
        // World position & orientation
        pos:        new THREE.Vector3(0, 0.5, 0),
        vel:        new THREE.Vector3(),
        yaw:        0,          // radians
        pitch:      0,
        roll:       0,
        // Derived
        speed:      0,          // m/s (signed, +forward)
        speedKmh:   0,
        // Drivetrain
        rpm:        800,
        gear:       1,
        throttle:   0,
        brake:      0,
        steer:      0,          // -1..1
        handbrake:  false,
        // Physics internals
        angularVel: 0,          // yaw rate rad/s
        slipAngle:  0,
        lateralG:   0,
        isDrifting: false,
        // Wheel states (FL, FR, RL, RR)
        wheels: [
            { rotation: 0, suspOffset: 0, slipRatio: 0 },
            { rotation: 0, suspOffset: 0, slipRatio: 0 },
            { rotation: 0, suspOffset: 0, slipRatio: 0 },
            { rotation: 0, suspOffset: 0, slipRatio: 0 },
        ],
    },
    // Camera
    camera: {
        mode: 1,    // 0=FP, 1=TP, 2=hood, 3=cinematic
        names: ['FIRST PERSON', 'THIRD PERSON', 'HOOD CAM', 'CINEMATIC'],
        tpYaw:  0,
        tpPitch: 0.3,
        tpDist: 9,
        cinematicAngle: 0,
        cinematicHeight: 4,
    },
    // World / time
    world: {
        time: 0.35,     // 0..1 (fraction of day, 0.25=6am, 0.75=6pm)
        traffic: [],
        pedestrians: [],
    },
    // Rendering
    frameCount: 0,
    fps: 60,
    fpsBuffer: [],
    lastTimestamp: 0,
    hudVisible: true,
    ctrlPanelOpen: true,
};

/* ============================================================
   2. THREE.JS SETUP
   ============================================================ */

let renderer, scene, camera, composer;
let clock = new THREE.Clock();

function initRenderer() {
    const canvas = document.getElementById('game-canvas');
    renderer = new THREE.WebGLRenderer({
        canvas,
        antialias: true,
        powerPreference: 'high-performance',
    });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.shadowMap.enabled = true;
    renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    renderer.outputEncoding  = THREE.sRGBEncoding;
    renderer.toneMapping     = THREE.ACESFilmicToneMapping;
    renderer.toneMappingExposure = 1.0;
    renderer.physicallyCorrectLights = true;

    scene = new THREE.Scene();
    scene.fog = new THREE.FogExp2(0x8ec5fc, 0.006);

    camera = new THREE.PerspectiveCamera(70, window.innerWidth / window.innerHeight, 0.1, 1000);
    camera.position.set(0, 5, 10);

    // Post-processing
    try {
        composer = new THREE.EffectComposer(renderer);
        const renderPass = new THREE.RenderPass(scene, camera);
        composer.addPass(renderPass);
        const bloomPass = new THREE.UnrealBloomPass(
            new THREE.Vector2(window.innerWidth, window.innerHeight),
            CONFIG.BLOOM_STRENGTH, CONFIG.BLOOM_RADIUS, CONFIG.BLOOM_THRESHOLD
        );
        composer.addPass(bloomPass);
    } catch(e) {
        // Fallback: no post-processing
        composer = null;
    }

    window.addEventListener('resize', onResize);
}

function onResize() {
    renderer.setSize(window.innerWidth, window.innerHeight);
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    if (composer) composer.setSize(window.innerWidth, window.innerHeight);
}

/* ============================================================
   3. LIGHTING & SKY
   ============================================================ */

let sunLight, ambientLight, hemiLight, moonLight;
let skyMesh, sunSphere, moonSphere;

function initLighting() {
    // Ambient
    ambientLight = new THREE.AmbientLight(0xffeedd, 0.3);
    scene.add(ambientLight);

    // Hemisphere (sky/ground)
    hemiLight = new THREE.HemisphereLight(0x87ceeb, 0x3d2b1f, 0.6);
    scene.add(hemiLight);

    // Sun directional light
    sunLight = new THREE.DirectionalLight(0xfff5e0, 2.5);
    sunLight.castShadow = true;
    sunLight.shadow.mapSize.set(CONFIG.SHADOW_MAP_SIZE, CONFIG.SHADOW_MAP_SIZE);
    sunLight.shadow.camera.near = 1;
    sunLight.shadow.camera.far  = 400;
    sunLight.shadow.camera.left = sunLight.shadow.camera.bottom = -120;
    sunLight.shadow.camera.right = sunLight.shadow.camera.top  =  120;
    sunLight.shadow.bias = -0.001;
    scene.add(sunLight);
    scene.add(sunLight.target);

    // Moon
    moonLight = new THREE.DirectionalLight(0x8888ff, 0.3);
    scene.add(moonLight);

    // Visual sun disc
    const sunGeo = new THREE.SphereGeometry(3, 16, 16);
    const sunMat = new THREE.MeshBasicMaterial({ color: 0xfffae0 });
    sunSphere = new THREE.Mesh(sunGeo, sunMat);
    scene.add(sunSphere);

    // Visual moon disc
    const moonGeo = new THREE.SphereGeometry(2, 16, 16);
    const moonMat = new THREE.MeshBasicMaterial({ color: 0xccccff });
    moonSphere = new THREE.Mesh(moonGeo, moonMat);
    scene.add(moonSphere);

    // Sky dome
    const skyGeo = new THREE.SphereGeometry(500, 32, 32);
    // We'll use a ShaderMaterial for gradient sky
    const skyMat = new THREE.ShaderMaterial({
        side: THREE.BackSide,
        uniforms: {
            topColor:    { value: new THREE.Color(0x1a6bcc) },
            bottomColor: { value: new THREE.Color(0x8ec5fc) },
            horizon:     { value: new THREE.Color(0xffb347) },
            sunPos:      { value: new THREE.Vector3(0, 1, 0) },
            timeOfDay:   { value: 0.5 },
        },
        vertexShader: `
            varying vec3 vWorldPos;
            void main() {
                vWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;
                gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
            }
        `,
        fragmentShader: `
            uniform vec3 topColor;
            uniform vec3 bottomColor;
            uniform vec3 horizon;
            uniform float timeOfDay;
            varying vec3 vWorldPos;
            void main() {
                float h = normalize(vWorldPos).y;
                float nightFactor = 1.0 - clamp(timeOfDay * 2.0 - 0.5, 0.0, 1.0);
                vec3 dayColor = mix(horizon, topColor, max(h, 0.0));
                dayColor = mix(bottomColor, dayColor, step(0.0, h));
                vec3 nightColor = mix(vec3(0.01,0.01,0.04), vec3(0.02,0.02,0.08), max(h,0.0));
                gl_FragColor = vec4(mix(dayColor, nightColor, nightFactor), 1.0);
            }
        `,
    });
    skyMesh = new THREE.Mesh(skyGeo, skyMat);
    scene.add(skyMesh);
}

function updateDayNight(dt) {
    STATE.world.time = (STATE.world.time + dt / CONFIG.DAY_DURATION) % 1.0;
    const t = STATE.world.time;

    // Sun angle (rises at 0.25, sets at 0.75)
    const sunAngle = (t - 0.25) * Math.PI * 2;
    const sunX = Math.cos(sunAngle) * 300;
    const sunY = Math.sin(sunAngle) * 200;
    const sunZ = -80;

    sunLight.position.set(sunX, sunY, sunZ);
    sunLight.target.position.copy(STATE.car.pos);
    sunSphere.position.set(
        STATE.car.pos.x + Math.cos(sunAngle) * 480,
        Math.sin(sunAngle) * 280,
        STATE.car.pos.z + sunZ * 0.5
    );
    moonSphere.position.set(
        STATE.car.pos.x - Math.cos(sunAngle) * 480,
        -Math.sin(sunAngle) * 280,
        STATE.car.pos.z - sunZ * 0.5
    );

    const isDay = sunY > 0;
    const dayFraction = Math.max(0, Math.min(1, sunY / 100));
    const dawnDusk = Math.max(0, 1 - Math.abs(sunY / 80));

    // Sun intensity
    sunLight.intensity = isDay ? dayFraction * 2.5 : 0;
    moonLight.intensity = isDay ? 0 : 0.4;

    // Ambient
    ambientLight.intensity = 0.1 + dayFraction * 0.5;
    ambientLight.color.setHSL(0.08, 0.3 + dawnDusk * 0.5, 0.2 + dayFraction * 0.6);

    // Hemisphere
    hemiLight.skyColor.setHSL(0.6, 0.8, 0.1 + dayFraction * 0.7);
    hemiLight.groundColor.setHSL(0.15, 0.5, 0.05 + dayFraction * 0.3);

    // Sky shader
    if (skyMesh.material.uniforms) {
        skyMesh.material.uniforms.timeOfDay.value = dayFraction;
        const hColor = dawnDusk > 0.3 ? new THREE.Color(0xff7733) : new THREE.Color(0x8ec5fc);
        skyMesh.material.uniforms.horizon.value.lerp(hColor, 0.1);
    }

    // Fog color
    const fogColor = new THREE.Color();
    fogColor.setHSL(0.6, 0.4, 0.05 + dayFraction * 0.6);
    scene.fog.color.copy(fogColor);
    renderer.setClearColor(fogColor);

    // Tone mapping exposure
    renderer.toneMappingExposure = 0.4 + dayFraction * 0.8;

    // HUD clock
    const hours   = Math.floor(t * 24);
    const minutes = Math.floor((t * 24 - hours) * 60);
    document.getElementById('time-display').textContent =
        `${String(hours).padStart(2,'0')}:${String(minutes).padStart(2,'0')}`;
}

/* ============================================================
   4. WORLD GENERATION
   ============================================================ */

// Shared material cache
const MAT = {
    road:      null,
    sidewalk:  null,
    grass:     null,
    building:  [],
};

let roadNetwork = [];   // array of {x1,z1,x2,z2} segments for minimap
let worldObjects = [];  // collideable objects

function initWorld() {
    // Ground plane (grass/terrain)
    const groundGeo = new THREE.PlaneGeometry(1000, 1000, 64, 64);
    // Slight terrain deformation
    const posArr = groundGeo.attributes.position.array;
    for (let i = 0; i < posArr.length; i += 3) {
        const x = posArr[i], z = posArr[i+2];
        const dist = Math.sqrt(x*x + z*z);
        if (dist > 250) posArr[i+1] = (Math.random() - 0.5) * 1.5;
    }
    groundGeo.computeVertexNormals();

    MAT.grass = new THREE.MeshStandardMaterial({
        color: 0x3a7d3a,
        roughness: 1,
        metalness: 0,
    });
    const ground = new THREE.Mesh(groundGeo, MAT.grass);
    ground.rotation.x = -Math.PI / 2;
    ground.receiveShadow = true;
    scene.add(ground);

    buildRoadGrid();
    buildBuildings();
    buildStreetFurniture();
    buildTrafficLights();
}

function buildRoadGrid() {
    MAT.road = new THREE.MeshStandardMaterial({
        color: 0x252525,
        roughness: 0.95,
        metalness: 0.05,
    });
    MAT.sidewalk = new THREE.MeshStandardMaterial({
        color: 0x9b9b9b,
        roughness: 1,
        metalness: 0,
    });

    const half = CONFIG.CITY_SIZE / 2;
    const step = CONFIG.BLOCK_SIZE;
    const rw   = CONFIG.ROAD_WIDTH;

    // Roads along X-axis (east-west)
    for (let z = -half; z <= half; z += step) {
        const geo = new THREE.BoxGeometry(CONFIG.CITY_SIZE, 0.05, rw);
        const mesh = new THREE.Mesh(geo, MAT.road);
        mesh.position.set(0, 0.02, z);
        mesh.receiveShadow = true;
        scene.add(mesh);
        roadNetwork.push({ x1: -half, z1: z, x2: half, z2: z });

        // Road markings
        addRoadMarkings(0, 0.04, z, CONFIG.CITY_SIZE, rw, false);

        // Sidewalks
        [-1, 1].forEach(side => {
            const swGeo = new THREE.BoxGeometry(CONFIG.CITY_SIZE, 0.1, 2.5);
            const sw = new THREE.Mesh(swGeo, MAT.sidewalk);
            sw.position.set(0, 0.05, z + side * (rw / 2 + 1.25));
            sw.receiveShadow = true;
            scene.add(sw);
        });
    }

    // Roads along Z-axis (north-south)
    for (let x = -half; x <= half; x += step) {
        const geo = new THREE.BoxGeometry(rw, 0.05, CONFIG.CITY_SIZE);
        const mesh = new THREE.Mesh(geo, MAT.road);
        mesh.position.set(x, 0.02, 0);
        mesh.receiveShadow = true;
        scene.add(mesh);
        roadNetwork.push({ x1: x, z1: -half, x2: x, z2: half });

        addRoadMarkings(x, 0.04, 0, rw, CONFIG.CITY_SIZE, true);

        [-1, 1].forEach(side => {
            const swGeo = new THREE.BoxGeometry(2.5, 0.1, CONFIG.CITY_SIZE);
            const sw = new THREE.Mesh(swGeo, MAT.sidewalk);
            sw.position.set(x + side * (rw / 2 + 1.25), 0.05, 0);
            sw.receiveShadow = true;
            scene.add(sw);
        });
    }

    // Intersections (fill gaps)
    for (let z = -half; z <= half; z += step) {
        for (let x = -half; x <= half; x += step) {
            const geo = new THREE.BoxGeometry(rw, 0.06, rw);
            const mesh = new THREE.Mesh(geo, MAT.road);
            mesh.position.set(x, 0.025, z);
            mesh.receiveShadow = true;
            scene.add(mesh);
        }
    }
}

function addRoadMarkings(cx, cy, cz, lenX, lenZ, alongZ) {
    const markMat = new THREE.MeshStandardMaterial({ color: 0xffff99, emissive: 0x555500 });
    const dashLen = 3, dashGap = 4, dashW = 0.2;
    const totalLen = alongZ ? lenZ : lenX;
    const count = Math.floor(totalLen / (dashLen + dashGap));
    for (let i = 0; i < count; i++) {
        const offset = -totalLen/2 + i * (dashLen + dashGap) + dashLen/2;
        const geo = alongZ
            ? new THREE.BoxGeometry(dashW, 0.01, dashLen)
            : new THREE.BoxGeometry(dashLen, 0.01, dashW);
        const m = new THREE.Mesh(geo, markMat);
        m.position.set(
            alongZ ? cx : cx + offset,
            cy + 0.01,
            alongZ ? cz + offset : cz
        );
        scene.add(m);
    }
}

function buildBuildings() {
    const half = CONFIG.CITY_SIZE / 2 - CONFIG.ROAD_WIDTH;
    const step = CONFIG.BLOCK_SIZE;
    const margin = CONFIG.ROAD_WIDTH / 2 + 3;

    const buildingColors = [
        0x8b7355, 0x6b8cba, 0x7a9e7e, 0xb5a4a4,
        0x5d6b8a, 0x8a6b5d, 0x9e9e9e, 0x7a7a8a,
    ];

    for (let bz = -half; bz < half; bz += step) {
        for (let bx = -half; bx < half; bx += step) {
            // Skip road intersections
            const nearRoadX = Math.abs(bx % step) < margin || Math.abs(bx % step) > step - margin;
            const nearRoadZ = Math.abs(bz % step) < margin || Math.abs(bz % step) > step - margin;
            if (nearRoadX && nearRoadZ) continue;

            // Place 1-4 buildings per block
            const numInBlock = 1 + Math.floor(Math.random() * 3);
            for (let b = 0; b < numInBlock; b++) {
                const w = 6 + Math.random() * 14;
                const d = 6 + Math.random() * 14;
                const h = 4 + Math.random() * (Math.random() > 0.7 ? 60 : 20);

                const offX = bx + (step/2 - margin) * (Math.random() * 2 - 1) * 0.6;
                const offZ = bz + (step/2 - margin) * (Math.random() * 2 - 1) * 0.6;

                // Keep away from roads
                const distToRoadX = Math.abs(offX % step);
                const distToRoadZ = Math.abs(offZ % step);
                if (Math.min(distToRoadX, step - distToRoadX) < margin ||
                    Math.min(distToRoadZ, step - distToRoadZ) < margin) continue;

                const baseColor = buildingColors[Math.floor(Math.random() * buildingColors.length)];
                buildBuilding(offX, offZ, w, h, d, baseColor);
            }
        }
    }
}

function buildBuilding(x, z, w, h, d, color) {
    // Main body
    const geo = new THREE.BoxGeometry(w, h, d);
    const mat = new THREE.MeshStandardMaterial({
        color,
        roughness: 0.7 + Math.random() * 0.3,
        metalness: Math.random() * 0.2,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(x, h / 2, z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);

    // Add to collideable list (simplified AABB)
    worldObjects.push({
        type: 'building',
        minX: x - w/2, maxX: x + w/2,
        minZ: z - d/2, maxZ: z + d/2,
        height: h,
    });

    // Windows (emissive strips)
    if (h > 6) {
        const wMat = new THREE.MeshStandardMaterial({
            color: 0xffffcc,
            emissive: 0x887744,
            emissiveIntensity: 0.5,
            roughness: 0.2,
            metalness: 0.8,
        });
        const floors = Math.floor(h / 3);
        for (let f = 1; f < floors; f++) {
            for (let s = 0; s < 4; s++) {
                // Windows on each face
                const wGeo = new THREE.PlaneGeometry(w * 0.7, 1.4);
                const wm   = new THREE.Mesh(wGeo, wMat);
                const offY = -h/2 + f * 3 + 1;
                if (s === 0) { wm.position.set(x, h/2 + offY, z + d/2 + 0.01); }
                else if (s === 1) { wm.position.set(x, h/2 + offY, z - d/2 - 0.01); wm.rotation.y = Math.PI; }
                else if (s === 2) { wm.position.set(x + w/2 + 0.01, h/2 + offY, z); wm.rotation.y = Math.PI/2; }
                else { wm.position.set(x - w/2 - 0.01, h/2 + offY, z); wm.rotation.y = -Math.PI/2; }
                scene.add(wm);
            }
        }
    }

    // Roof detail for tall buildings
    if (h > 25) {
        const roofGeo = new THREE.BoxGeometry(w * 0.3, 4, d * 0.3);
        const roofMat = new THREE.MeshStandardMaterial({ color: 0x888888, roughness: 0.8 });
        const roof = new THREE.Mesh(roofGeo, roofMat);
        roof.position.set(x, h + 2, z);
        roof.castShadow = true;
        scene.add(roof);

        // Antenna
        const antGeo = new THREE.CylinderGeometry(0.05, 0.05, 6);
        const ant = new THREE.Mesh(antGeo, roofMat);
        ant.position.set(x, h + 7, z);
        scene.add(ant);

        // Blinking light on top
        const lightGeo = new THREE.SphereGeometry(0.2);
        const lightMat = new THREE.MeshBasicMaterial({ color: 0xff0000 });
        const blink = new THREE.Mesh(lightGeo, lightMat);
        blink.position.set(x, h + 10.2, z);
        blink.userData.blinkOffset = Math.random() * Math.PI * 2;
        scene.add(blink);
    }
}

function buildStreetFurniture() {
    const half = CONFIG.CITY_SIZE / 2;
    const step = CONFIG.BLOCK_SIZE;

    for (let z = -half; z <= half; z += step) {
        for (let x = -half; x <= half; x += step * 0.5) {
            // Street lamps
            const side = Math.random() > 0.5 ? 1 : -1;
            addStreetLamp(x + (Math.random() - 0.5) * 4, z + side * (CONFIG.ROAD_WIDTH / 2 + 2.5));
        }
    }
}

function addStreetLamp(x, z) {
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x555555, metalness: 0.8, roughness: 0.3 });
    const poleGeo = new THREE.CylinderGeometry(0.08, 0.1, 6);
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.set(x, 3, z);
    pole.castShadow = true;
    scene.add(pole);

    // Arm
    const armGeo = new THREE.CylinderGeometry(0.05, 0.05, 2);
    const arm = new THREE.Mesh(armGeo, poleMat);
    arm.rotation.z = Math.PI / 2;
    arm.position.set(x + 1, 6.1, z);
    scene.add(arm);

    // Light housing
    const houseGeo = new THREE.BoxGeometry(0.4, 0.2, 0.8);
    const houseMat = new THREE.MeshStandardMaterial({ color: 0x333333 });
    const house = new THREE.Mesh(houseGeo, houseMat);
    house.position.set(x + 1.8, 6.0, z);
    scene.add(house);

    // Point light
    const ptLight = new THREE.PointLight(0xffe0a0, 1.5, 18);
    ptLight.position.set(x + 1.8, 5.6, z);
    ptLight.castShadow = false;
    ptLight.userData.isLamp = true;
    scene.add(ptLight);

    // Glow bulb (emissive)
    const bulbGeo = new THREE.SphereGeometry(0.15);
    const bulbMat = new THREE.MeshBasicMaterial({ color: 0xffe080 });
    const bulb = new THREE.Mesh(bulbGeo, bulbMat);
    bulb.position.copy(ptLight.position);
    bulb.userData.isLamp = true;
    scene.add(bulb);
}

function buildTrafficLights() {
    const half = CONFIG.CITY_SIZE / 2;
    const step = CONFIG.BLOCK_SIZE;
    const rw   = CONFIG.ROAD_WIDTH / 2;

    for (let z = -half; z <= half; z += step) {
        for (let x = -half; x <= half; x += step) {
            // One traffic light per intersection (simplified)
            addTrafficLight(x + rw + 0.5, z + rw + 0.5, (x + z) / step);
        }
    }
}

function addTrafficLight(x, z, phaseOffset) {
    const poleMat = new THREE.MeshStandardMaterial({ color: 0x333333, metalness: 0.7 });
    const poleGeo = new THREE.CylinderGeometry(0.1, 0.12, 5);
    const pole = new THREE.Mesh(poleGeo, poleMat);
    pole.position.set(x, 2.5, z);
    scene.add(pole);

    const boxGeo = new THREE.BoxGeometry(0.5, 1.5, 0.5);
    const boxMat = new THREE.MeshStandardMaterial({ color: 0x111111 });
    const box = new THREE.Mesh(boxGeo, boxMat);
    box.position.set(x, 5.75, z);
    scene.add(box);

    const colors = [0xff2200, 0xffaa00, 0x00ff44];
    const lights = [];
    colors.forEach((c, i) => {
        const sGeo = new THREE.SphereGeometry(0.13);
        const sMat = new THREE.MeshStandardMaterial({
            color: c,
            emissive: c,
            emissiveIntensity: 0.2,
        });
        const s = new THREE.Mesh(sGeo, sMat);
        s.position.set(x, 5.1 + (2 - i) * 0.45, z + 0.26);
        s.userData.baseColor = c;
        s.userData.trafficIndex = i;
        scene.add(s);
        lights.push(s);
    });

    scene.userData.trafficLights = scene.userData.trafficLights || [];
    scene.userData.trafficLights.push({ lights, phase: phaseOffset % 3 });
}

function updateTrafficLights(elapsed) {
    if (!scene.userData.trafficLights) return;
    const cycleTime = 8; // seconds per phase
    const phase = Math.floor(elapsed / cycleTime) % 3;

    scene.userData.trafficLights.forEach(tl => {
        const localPhase = (phase + Math.floor(tl.phase)) % 3;
        tl.lights.forEach((light, i) => {
            const on = (i === localPhase);
            light.material.emissiveIntensity = on ? 2.5 : 0.05;
            light.material.color.set(on ? light.userData.baseColor : 0x222222);
        });
    });
}

/* ============================================================
   5. CAR MODEL
   ============================================================ */

let carGroup;       // top-level group
let carBody;        // main body mesh
let carWheelMeshes; // array [FL, FR, RL, RR]
let steeringWheelMesh;
let carHeadlights = [];
let carTaillights = [];
let wheelFL_pivot, wheelFR_pivot; // for steering

function buildCarModel() {
    carGroup = new THREE.Group();
    scene.add(carGroup);

    // ---- Body ----
    const bodyMat = new THREE.MeshStandardMaterial({
        color: 0xcc2200,
        roughness: 0.25,
        metalness: 0.85,
        envMapIntensity: 1.0,
    });
    const cabinMat = new THREE.MeshStandardMaterial({
        color: 0x111111,
        roughness: 0.3,
        metalness: 0.6,
    });
    const glassMat = new THREE.MeshStandardMaterial({
        color: 0x88bbcc,
        roughness: 0.05,
        metalness: 0.0,
        transparent: true,
        opacity: 0.4,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
        color: 0xdddddd,
        roughness: 0.1,
        metalness: 1.0,
    });
    const darkMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 });
    const lightMat = new THREE.MeshStandardMaterial({ color: 0xffffff, emissive: 0xffffff, emissiveIntensity: 0 });
    const tailMat  = new THREE.MeshStandardMaterial({ color: 0xff2200, emissive: 0xff2200, emissiveIntensity: 0.5 });

    // Lower body
    const bodyGeo = new THREE.BoxGeometry(1.85, 0.52, 4.3);
    carBody = new THREE.Mesh(bodyGeo, bodyMat);
    carBody.position.y = 0.34;
    carBody.castShadow = true;
    carGroup.add(carBody);

    // Hood (front slope)
    const hoodGeo = new THREE.BoxGeometry(1.8, 0.1, 1.2);
    const hood = new THREE.Mesh(hoodGeo, bodyMat);
    hood.position.set(0, 0.68, 1.0);
    hood.rotation.x = 0.15;
    hood.castShadow = true;
    carGroup.add(hood);

    // Cabin upper
    const cabinGeo = new THREE.BoxGeometry(1.65, 0.55, 1.9);
    const cabin = new THREE.Mesh(cabinGeo, bodyMat);
    cabin.position.set(0, 0.92, -0.1);
    cabin.castShadow = true;
    carGroup.add(cabin);

    // Windshield
    const wsGeo = new THREE.BoxGeometry(1.5, 0.55, 0.08);
    const ws = new THREE.Mesh(wsGeo, glassMat);
    ws.position.set(0, 0.92, 0.82);
    ws.rotation.x = 0.35;
    carGroup.add(ws);

    // Rear window
    const rwGeo = new THREE.BoxGeometry(1.5, 0.5, 0.08);
    const rw = new THREE.Mesh(rwGeo, glassMat);
    rw.position.set(0, 0.92, -0.98);
    rw.rotation.x = -0.35;
    carGroup.add(rw);

    // Side windows (L/R)
    [-1, 1].forEach(side => {
        const swGeo = new THREE.BoxGeometry(0.05, 0.42, 1.6);
        const sw = new THREE.Mesh(swGeo, glassMat);
        sw.position.set(side * 0.86, 0.92, -0.1);
        carGroup.add(sw);
    });

    // Trunk/rear
    const trunkGeo = new THREE.BoxGeometry(1.8, 0.22, 0.7);
    const trunk = new THREE.Mesh(trunkGeo, bodyMat);
    trunk.position.set(0, 0.56, -1.85);
    trunk.castShadow = true;
    carGroup.add(trunk);

    // Front bumper
    const fbGeo = new THREE.BoxGeometry(1.9, 0.26, 0.18);
    const fb = new THREE.Mesh(fbGeo, bodyMat);
    fb.position.set(0, 0.22, 2.22);
    carGroup.add(fb);

    // Rear bumper
    const rbGeo = new THREE.BoxGeometry(1.9, 0.26, 0.18);
    const rb = new THREE.Mesh(rbGeo, bodyMat);
    rb.position.set(0, 0.22, -2.22);
    carGroup.add(rb);

    // Door handles / trim
    [-1, 1].forEach(side => {
        const dhGeo = new THREE.BoxGeometry(0.04, 0.04, 0.3);
        const dh = new THREE.Mesh(dhGeo, chromeMat);
        dh.position.set(side * 0.94, 0.62, -0.15);
        carGroup.add(dh);
    });

    // Grille
    const grilleGeo = new THREE.BoxGeometry(1.1, 0.22, 0.08);
    const grille = new THREE.Mesh(grilleGeo, darkMat);
    grille.position.set(0, 0.35, 2.23);
    carGroup.add(grille);

    // --- Headlights ---
    [-0.62, 0.62].forEach((xOff, i) => {
        const hlGeo = new THREE.BoxGeometry(0.32, 0.14, 0.1);
        const hl = new THREE.Mesh(hlGeo, lightMat.clone());
        hl.position.set(xOff, 0.56, 2.2);
        carGroup.add(hl);
        carHeadlights.push(hl);

        const ptL = new THREE.SpotLight(0xfff5dd, 0, 40, 0.45, 0.3);
        ptL.position.set(xOff, 0.55, 2.0);
        ptL.target.position.set(xOff * 0.3, -1.5, 25);
        carGroup.add(ptL);
        carGroup.add(ptL.target);
        carHeadlights.push(ptL);
    });

    // --- Tail lights ---
    [-0.62, 0.62].forEach(xOff => {
        const tlGeo = new THREE.BoxGeometry(0.32, 0.16, 0.08);
        const tl = new THREE.Mesh(tlGeo, tailMat.clone());
        tl.position.set(xOff, 0.5, -2.21);
        carGroup.add(tl);
        carTaillights.push(tl);
    });

    // Exhaust pipes
    [-0.35, 0.35].forEach(xOff => {
        const exGeo = new THREE.CylinderGeometry(0.05, 0.06, 0.25);
        const ex = new THREE.Mesh(exGeo, chromeMat);
        ex.rotation.x = Math.PI / 2;
        ex.position.set(xOff, 0.12, -2.28);
        carGroup.add(ex);
    });

    // Side skirts
    [-1, 1].forEach(side => {
        const skirtGeo = new THREE.BoxGeometry(0.08, 0.14, 3.4);
        const skirt = new THREE.Mesh(skirtGeo, bodyMat);
        skirt.position.set(side * 0.96, 0.14, 0);
        carGroup.add(skirt);
    });

    // Spoiler
    const spoilerGeo = new THREE.BoxGeometry(1.7, 0.06, 0.28);
    const spoiler = new THREE.Mesh(spoilerGeo, bodyMat);
    spoiler.position.set(0, 0.82, -2.0);
    carGroup.add(spoiler);
    const spStandL = new THREE.Mesh(new THREE.BoxGeometry(0.06, 0.22, 0.08), chromeMat);
    spStandL.position.set(-0.75, 0.71, -2.0); carGroup.add(spStandL);
    const spStandR = spStandL.clone();
    spStandR.position.x = 0.75; carGroup.add(spStandR);

    // ---- Wheels ----
    carWheelMeshes = [];
    // Positions: FL, FR, RL, RR [x, z]
    const wheelPos = [
        [-0.88,  1.35],  // FL
        [ 0.88,  1.35],  // FR
        [-0.88, -1.35],  // RL
        [ 0.88, -1.35],  // RR
    ];

    wheelFL_pivot = new THREE.Group(); carGroup.add(wheelFL_pivot);
    wheelFR_pivot = new THREE.Group(); carGroup.add(wheelFR_pivot);

    wheelPos.forEach((wp, idx) => {
        const wheelGroup = new THREE.Group();
        const isFront = idx < 2;

        const tireMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 });
        const rimMat  = new THREE.MeshStandardMaterial({ color: 0xaaaaaa, metalness: 0.9, roughness: 0.2 });

        // Tire
        const tireGeo = new THREE.TorusGeometry(CONFIG.WHEEL_RADIUS, 0.1, 16, 32);
        const tire = new THREE.Mesh(tireGeo, tireMat);
        tire.rotation.y = Math.PI / 2;
        wheelGroup.add(tire);

        // Rim disc
        const rimGeo = new THREE.CylinderGeometry(
            CONFIG.WHEEL_RADIUS - 0.08,
            CONFIG.WHEEL_RADIUS - 0.08, 0.16, 20
        );
        const rim = new THREE.Mesh(rimGeo, rimMat);
        rim.rotation.z = Math.PI / 2;
        wheelGroup.add(rim);

        // Spokes
        for (let s = 0; s < 5; s++) {
            const spokeGeo = new THREE.BoxGeometry(0.14, CONFIG.WHEEL_RADIUS * 1.7, 0.04);
            const spoke = new THREE.Mesh(spokeGeo, rimMat);
            spoke.rotation.z = (s / 5) * Math.PI * 2;
            rim.add(spoke);
        }

        // Hub cap
        const hubGeo = new THREE.CylinderGeometry(0.07, 0.07, 0.18, 12);
        const hub = new THREE.Mesh(hubGeo, rimMat);
        hub.rotation.z = Math.PI / 2;
        wheelGroup.add(hub);

        wheelGroup.castShadow = true;
        wheelGroup.position.set(wp[0], 0.33, wp[1]);

        if (isFront) {
            const pivot = idx === 0 ? wheelFL_pivot : wheelFR_pivot;
            pivot.position.set(wp[0], 0.33, wp[1]);
            pivot.add(wheelGroup);
            wheelGroup.position.set(0, 0, 0);
        } else {
            carGroup.add(wheelGroup);
        }

        carWheelMeshes.push(wheelGroup);
    });

    // ---- Steering Wheel ----
    steeringWheelMesh = buildSteeringWheel();
    steeringWheelMesh.position.set(0.22, 0.88, 0.6);
    steeringWheelMesh.rotation.x = -Math.PI / 4;
    carGroup.add(steeringWheelMesh);

    // Dashboard
    const dashGeo = new THREE.BoxGeometry(1.65, 0.25, 0.55);
    const dashMat = new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.8 });
    const dash = new THREE.Mesh(dashGeo, dashMat);
    dash.position.set(0, 0.72, 0.65);
    carGroup.add(dash);

    // Instrument cluster on dash
    const clusterGeo = new THREE.BoxGeometry(0.55, 0.18, 0.05);
    const clusterMat = new THREE.MeshStandardMaterial({ color: 0x000000, roughness: 0.5 });
    const cluster = new THREE.Mesh(clusterGeo, clusterMat);
    cluster.position.set(-0.15, 0.84, 0.64);
    carGroup.add(cluster);

    // Interior floor / tunnel
    const floorGeo = new THREE.BoxGeometry(1.5, 0.05, 3.2);
    const floorMat = new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 1 });
    const floorMesh = new THREE.Mesh(floorGeo, floorMat);
    floorMesh.position.set(0, 0.1, 0);
    carGroup.add(floorMesh);

    // Headlight on/off based on time
    updateCarLights();
}

function buildSteeringWheel() {
    const g = new THREE.Group();
    const rimMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.5 });
    const hubMat = new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.7 });

    const rimGeo = new THREE.TorusGeometry(0.11, 0.015, 8, 32);
    const rim = new THREE.Mesh(rimGeo, rimMat);
    g.add(rim);

    for (let i = 0; i < 3; i++) {
        const spokeGeo = new THREE.BoxGeometry(0.015, 0.09, 0.015);
        const spoke = new THREE.Mesh(spokeGeo, hubMat);
        spoke.rotation.z = (i / 3) * Math.PI * 2;
        spoke.position.y = 0.045;
        g.add(spoke);
    }

    const hubGeo = new THREE.CylinderGeometry(0.025, 0.025, 0.025, 12);
    const hub = new THREE.Mesh(hubGeo, hubMat);
    hub.rotation.x = Math.PI / 2;
    g.add(hub);

    return g;
}

function updateCarLights() {
    const nightFactor = STATE.world.time < 0.25 || STATE.world.time > 0.8;
    const intensity = nightFactor ? 2.5 : 0;

    carHeadlights.forEach(hl => {
        if (hl.isSpotLight) hl.intensity = intensity;
        else if (hl.material) hl.material.emissiveIntensity = nightFactor ? 3 : 0;
    });

    carTaillights.forEach(tl => {
        tl.material.emissiveIntensity = nightFactor ? 2 : 0.5;
    });

    // Street lamps
    scene.traverse(obj => {
        if (obj.userData.isLamp) {
            if (obj.isPointLight) obj.intensity = nightFactor ? 1.8 : 0;
            else if (obj.material) obj.material.color.setHex(nightFactor ? 0xffe080 : 0x888855);
        }
    });
}

/* ============================================================
   6. TRAFFIC VEHICLES
   ============================================================ */

function buildTrafficCars() {
    const colors = [0x2244aa, 0x228822, 0xcc8822, 0x888888, 0xaa2222, 0x222288, 0xaaaaaa];
    const half = CONFIG.CITY_SIZE / 2 - 10;

    for (let i = 0; i < CONFIG.NUM_TRAFFIC; i++) {
        const color = colors[Math.floor(Math.random() * colors.length)];
        const group = buildSimpleCar(color);

        // Snap to a road
        const onX = Math.random() > 0.5;
        const roads = [
            -CONFIG.CITY_SIZE / 2 + CONFIG.BLOCK_SIZE * Math.floor(Math.random() * (CONFIG.CITY_SIZE / CONFIG.BLOCK_SIZE)),
        ];
        const roadCoord = roads[0];

        const t = {
            group,
            onX,
            roadCoord: Math.round(roadCoord / CONFIG.BLOCK_SIZE) * CONFIG.BLOCK_SIZE,
            progress: Math.random() * CONFIG.CITY_SIZE,
            speed: CONFIG.TRAFFIC_SPEED * (0.7 + Math.random() * 0.6),
            dir: Math.random() > 0.5 ? 1 : -1,
            laneOffset: (Math.random() - 0.5) * 4,
        };
        STATE.world.traffic.push(t);
        scene.add(group);
        updateTrafficCarPos(t);
    }
}

function buildSimpleCar(color) {
    const g = new THREE.Group();
    const mat = new THREE.MeshStandardMaterial({ color, roughness: 0.4, metalness: 0.6 });
    const body = new THREE.Mesh(new THREE.BoxGeometry(1.7, 0.45, 3.8), mat);
    body.position.y = 0.35;
    body.castShadow = true;
    g.add(body);

    const cabin = new THREE.Mesh(new THREE.BoxGeometry(1.55, 0.5, 1.7), mat);
    cabin.position.set(0, 0.82, -0.1);
    g.add(cabin);

    const wMat = new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.9 });
    [[-0.85, 1.1], [0.85, 1.1], [-0.85, -1.1], [0.85, -1.1]].forEach(([x, z]) => {
        const w = new THREE.Mesh(new THREE.CylinderGeometry(0.3, 0.3, 0.22, 12), wMat);
        w.rotation.z = Math.PI / 2;
        w.position.set(x, 0.31, z);
        w.castShadow = true;
        g.add(w);
    });

    // Headlights / taillights (basic)
    const hlMat = new THREE.MeshStandardMaterial({ color: 0xffffee, emissive: 0xffffee, emissiveIntensity: 0.5 });
    const tlMat = new THREE.MeshStandardMaterial({ color: 0xff3300, emissive: 0xff3300, emissiveIntensity: 0.5 });
    [[-0.5, 1.92], [0.5, 1.92]].forEach(([x, z]) => {
        const h = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.12, 0.06), hlMat);
        h.position.set(x, 0.52, z);
        g.add(h);
    });
    [[-0.5, -1.92], [0.5, -1.92]].forEach(([x, z]) => {
        const h = new THREE.Mesh(new THREE.BoxGeometry(0.25, 0.12, 0.06), tlMat);
        h.position.set(x, 0.52, z);
        g.add(h);
    });

    return g;
}

function updateTrafficCarPos(t) {
    const half = CONFIG.CITY_SIZE / 2;
    if (t.progress > half * 2) t.progress -= half * 2;
    if (t.progress < 0) t.progress += half * 2;

    const worldCoord = -half + t.progress;

    if (t.onX) {
        t.group.position.set(worldCoord * t.dir, 0.0, t.roadCoord + t.laneOffset);
        t.group.rotation.y = t.dir > 0 ? 0 : Math.PI;
    } else {
        t.group.position.set(t.roadCoord + t.laneOffset, 0.0, worldCoord * t.dir);
        t.group.rotation.y = t.dir > 0 ? -Math.PI / 2 : Math.PI / 2;
    }
}

function updateTraffic(dt) {
    STATE.world.traffic.forEach(t => {
        t.progress += t.speed * dt;
        updateTrafficCarPos(t);
    });
}

/* ============================================================
   7. PEDESTRIANS
   ============================================================ */

function buildPedestrians() {
    const bodyColors = [0x3344aa, 0x884422, 0x228844, 0xaa3333, 0x777777, 0x44aa88];
    const half = CONFIG.CITY_SIZE / 2 - 5;

    for (let i = 0; i < CONFIG.NUM_PEDESTRIANS; i++) {
        const g = buildPedestrianMesh(bodyColors[i % bodyColors.length]);
        const roadCoord = (Math.floor(Math.random() * (CONFIG.CITY_SIZE / CONFIG.BLOCK_SIZE)) - CONFIG.CITY_SIZE / CONFIG.BLOCK_SIZE / 2) * CONFIG.BLOCK_SIZE;
        const onX = Math.random() > 0.5;
        const p = {
            group: g,
            onX,
            roadCoord,
            progress: Math.random() * CONFIG.CITY_SIZE - CONFIG.CITY_SIZE / 2,
            speed: 0.8 + Math.random() * 0.8,
            dir: Math.random() > 0.5 ? 1 : -1,
            walkCycle: Math.random() * Math.PI * 2,
        };
        STATE.world.pedestrians.push(p);
        scene.add(g);
        updatePedestrianPos(p, 0);
    }
}

function buildPedestrianMesh(color) {
    const g = new THREE.Group();
    const bodyMat = new THREE.MeshStandardMaterial({ color, roughness: 0.9 });
    const skinMat = new THREE.MeshStandardMaterial({ color: 0xffcc99, roughness: 1 });

    // Body
    const body = new THREE.Mesh(new THREE.BoxGeometry(0.28, 0.42, 0.18), bodyMat);
    body.position.y = 0.85;
    g.add(body);

    // Head
    const head = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.22, 0.2), skinMat);
    head.position.y = 1.3;
    g.add(head);

    // Legs
    ['left', 'right'].forEach((side, i) => {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.1, 0.42, 0.12), bodyMat);
        leg.position.set(i === 0 ? -0.08 : 0.08, 0.41, 0);
        leg.userData.isLeg = true;
        leg.userData.phase = i * Math.PI;
        g.add(leg);
    });

    // Arms
    ['left', 'right'].forEach((side, i) => {
        const arm = new THREE.Mesh(new THREE.BoxGeometry(0.09, 0.35, 0.1), bodyMat);
        arm.position.set(i === 0 ? -0.2 : 0.2, 0.85, 0);
        arm.userData.isArm = true;
        arm.userData.phase = i * Math.PI;
        g.add(arm);
    });

    return g;
}

function updatePedestrianPos(p, dt) {
    const half = CONFIG.CITY_SIZE / 2;
    p.progress += p.speed * dt * p.dir;
    if (p.progress > half) p.dir = -1;
    if (p.progress < -half) p.dir = 1;

    const sidewalkOff = CONFIG.ROAD_WIDTH / 2 + 1.5;
    if (p.onX) {
        p.group.position.set(p.progress, 0.0, p.roadCoord + sidewalkOff * (p.dir > 0 ? 1 : -1));
        p.group.rotation.y = p.dir > 0 ? 0 : Math.PI;
    } else {
        p.group.position.set(p.roadCoord + sidewalkOff * (p.dir > 0 ? 1 : -1), 0.0, p.progress);
        p.group.rotation.y = p.dir > 0 ? -Math.PI / 2 : Math.PI / 2;
    }

    // Walk cycle animation
    p.walkCycle += dt * p.speed * 4;
    p.group.children.forEach(child => {
        if (child.userData.isLeg) {
            child.rotation.x = Math.sin(p.walkCycle + child.userData.phase) * 0.5;
        }
        if (child.userData.isArm) {
            child.rotation.x = -Math.sin(p.walkCycle + child.userData.phase) * 0.4;
        }
    });
}

/* ============================================================
   8. CAR PHYSICS ENGINE
   ============================================================ */

/**
 * Complete vehicle dynamics model:
 * - Pacejka-inspired tire model (simplified)
 * - Weight transfer under acceleration/braking/cornering
 * - Individual wheel load calculation
 * - Gear shifting simulation
 * - Suspension spring/damper
 */

function updateCarPhysics(dt) {
    const car = STATE.car;
    const keys = STATE.keys;

    // ---- Input ----
    const throttleInput = keys['KeyW'] || keys['ArrowUp']    ? 1.0 : 0.0;
    const brakeInput    = keys['KeyS'] || keys['ArrowDown']  ? 1.0 : 0.0;
    const steerLeft     = keys['KeyA'] || keys['ArrowLeft']  ? 1.0 : 0.0;
    const steerRight    = keys['KeyD'] || keys['ArrowRight'] ? 1.0 : 0.0;
    car.handbrake       = !!(keys['Space']);

    // Smooth throttle & brake
    car.throttle = lerp(car.throttle, throttleInput, dt * 6);
    car.brake    = lerp(car.brake, brakeInput, dt * 8);

    // Smooth steering
    const steerTarget = steerRight - steerLeft;
    if (Math.abs(steerTarget) > 0.01) {
        car.steer = lerp(car.steer, steerTarget, dt * CONFIG.STEER_SPEED);
    } else {
        car.steer = lerp(car.steer, 0, dt * CONFIG.STEER_RETURN);
    }
    car.steer = clamp(car.steer, -1, 1);

    // ---- Forward velocity (car local space) ----
    const cosYaw = Math.cos(car.yaw);
    const sinYaw = Math.sin(car.yaw);
    // Local velocity components
    const velX = car.vel.x;
    const velZ = car.vel.z;
    const vLong =  velX * sinYaw + velZ * cosYaw;   // forward
    const vLat  =  velX * cosYaw - velZ * sinYaw;   // rightward

    car.speed    = vLong;
    car.speedKmh = vLong * 3.6;

    // ---- Gear management ----
    autoGearShift(car);

    // ---- Engine RPM ----
    const gearRatio   = CONFIG.GEAR_RATIOS[car.gear - 1];
    const wheelOmega  = Math.abs(vLong) / CONFIG.WHEEL_RADIUS;
    const engineRPM   = wheelOmega * gearRatio * CONFIG.FINAL_DRIVE * 60 / (2 * Math.PI);
    car.rpm = Math.max(CONFIG.IDLE_RPM, Math.min(engineRPM + CONFIG.IDLE_RPM * car.throttle * 0.5, CONFIG.MAX_RPM));

    // ---- Engine torque → wheel force ----
    const normalizedRPM = car.rpm / CONFIG.MAX_RPM;
    // Torque curve: peak around 0.5 RPM
    const torqueMult = Math.max(0.1, 1.0 - Math.pow(normalizedRPM - 0.5, 2) * 2.5);
    const engineTorque = CONFIG.ENGINE_TORQUE * torqueMult;
    const wheelTorque  = engineTorque * gearRatio * CONFIG.FINAL_DRIVE * car.throttle;
    const driveForce   = wheelTorque / CONFIG.WHEEL_RADIUS;

    // ---- Braking force ----
    let brakingForce = 0;
    if (car.brake > 0.01) {
        brakingForce = 8500 * car.brake;
    }
    if (car.handbrake) {
        brakingForce += 12000; // rear lock
    }

    // ---- Aerodynamic drag ----
    const vSq     = vLong * Math.abs(vLong);
    const airDrag = 0.5 * CONFIG.AIR_DENSITY * CONFIG.DRAG_COEFF * CONFIG.FRONTAL_AREA * vSq;
    const rollRes = CONFIG.ROLLING_RESIST * CONFIG.CAR_MASS * CONFIG.GRAVITY;

    // ---- Net longitudinal force ----
    let fLong;
    if (vLong >= 0) {
        // Forward
        fLong = driveForce - airDrag - rollRes - brakingForce * Math.sign(vLong);
    } else {
        // Reversing or engine braking
        const revForce = brakeInput > 0.5 ? -driveForce * 0.5 : 0;
        fLong = revForce - airDrag + rollRes - brakingForce * Math.sign(vLong);
    }

    // ---- Lateral (cornering) force (simplified Pacejka) ----
    // Slip angle
    const steerAngle = car.steer * CONFIG.MAX_STEER_ANGLE;
    let slipAngle = 0;
    const spd = Math.abs(vLong);
    if (spd > 0.5) {
        // Front axle slip angle = steer - arctan(vLat / vLong)
        slipAngle = steerAngle - Math.atan2(vLat + car.angularVel * 1.35, Math.max(spd, 1));
    }
    car.slipAngle = slipAngle;

    // Lateral force from slip angle (magic formula approximation)
    const maxLat = CONFIG.TIRE_GRIP_LAT * CONFIG.CAR_MASS * CONFIG.GRAVITY * 0.5;
    const Fy = maxLat * Math.sin(1.9 * Math.atan(slipAngle * 10.0));

    // Drift: when |slip| is high, reduce lateral force
    const driftThreshold = 0.15;
    car.isDrifting = Math.abs(slipAngle) > driftThreshold || car.handbrake;

    // ---- Weight transfer ----
    const accel = fLong / CONFIG.CAR_MASS;
    const weightTransferFront = CONFIG.CAR_MASS * CONFIG.GRAVITY * 0.5 - CONFIG.CAR_MASS * accel * 0.25;
    const weightTransferRear  = CONFIG.CAR_MASS * CONFIG.GRAVITY * 0.5 + CONFIG.CAR_MASS * accel * 0.25;

    // ---- Angular velocity (yaw) ----
    const wheelbase = 2.7;
    let yawTorque   = Fy * wheelbase * 0.55; // cornering yaw
    car.lateralG    = Fy / (CONFIG.CAR_MASS * CONFIG.GRAVITY);

    // Understeer/oversteer at limits
    if (car.isDrifting) {
        yawTorque *= 0.5;
        car.angularVel *= (1 - dt * 1.5);
    }
    const momentOfInertia = CONFIG.CAR_MASS * 1.2 * 1.2; // I = m*r^2
    car.angularVel += (yawTorque / momentOfInertia) * dt;
    car.angularVel *= Math.pow(0.98, dt * 60); // damping

    // Clamp angular velocity
    car.angularVel = clamp(car.angularVel, -2.5, 2.5);

    // ---- Integrate yaw ----
    car.yaw += car.angularVel * dt;

    // ---- Integrate velocity ----
    const fLongWorld_x = fLong * Math.sin(car.yaw);
    const fLongWorld_z = fLong * Math.cos(car.yaw);
    const fLatWorld_x  =  Fy * Math.cos(car.yaw);
    const fLatWorld_z  = -Fy * Math.sin(car.yaw);

    const totalFx = fLongWorld_x + fLatWorld_x;
    const totalFz = fLongWorld_z + fLatWorld_z;

    car.vel.x += (totalFx / CONFIG.CAR_MASS) * dt;
    car.vel.z += (totalFz / CONFIG.CAR_MASS) * dt;

    // Lateral damping (tire grip resists side slip)
    const latDamp = car.isDrifting ? 0.92 : 0.75;
    const vLatNew  = car.vel.x * cosYaw - car.vel.z * sinYaw;
    car.vel.x -= vLatNew * latDamp * Math.cos(car.yaw) * dt * 10;
    car.vel.z += vLatNew * latDamp * Math.sin(car.yaw) * dt * 10;

    // General damping
    car.vel.x *= Math.pow(0.995, dt * 60);
    car.vel.z *= Math.pow(0.995, dt * 60);

    // Speed limit
    const maxSpeed = 95; // ~342 km/h cap
    const currentSpeed = car.vel.length();
    if (currentSpeed > maxSpeed) car.vel.multiplyScalar(maxSpeed / currentSpeed);

    // ---- Integrate position ----
    car.pos.x += car.vel.x * dt;
    car.pos.z += car.vel.z * dt;

    // ---- World boundary ----
    const boundary = CONFIG.CITY_SIZE / 2 - 5;
    car.pos.x = clamp(car.pos.x, -boundary, boundary);
    car.pos.z = clamp(car.pos.z, -boundary, boundary);
    if (Math.abs(car.pos.x) >= boundary - 1 || Math.abs(car.pos.z) >= boundary - 1) {
        car.vel.multiplyScalar(0.3);
        car.angularVel *= 0.5;
    }

    // ---- Collision with buildings (AABB) ----
    worldObjects.forEach(obj => {
        const margin = 1.0;
        if (car.pos.x > obj.minX - margin && car.pos.x < obj.maxX + margin &&
            car.pos.z > obj.minZ - margin && car.pos.z < obj.maxZ + margin) {
            // Push out
            const cx = (obj.minX + obj.maxX) / 2;
            const cz = (obj.minZ + obj.maxZ) / 2;
            const dx = car.pos.x - cx;
            const dz = car.pos.z - cz;
            const dist = Math.sqrt(dx*dx + dz*dz);
            if (dist > 0.1) {
                const pushDist = 0.5;
                car.pos.x += (dx / dist) * pushDist;
                car.pos.z += (dz / dist) * pushDist;
                car.vel.multiplyScalar(0.2);
                car.angularVel *= 0.3;
            }
        }
    });

    // ---- Suspension ----
    updateSuspension(car, dt);

    // ---- Apply to 3D scene ----
    carGroup.position.set(car.pos.x, car.pos.y, car.pos.z);
    carGroup.rotation.y = car.yaw;
    carGroup.rotation.x = car.pitch;
    carGroup.rotation.z = car.roll;

    // Wheel rotation (visual)
    const wheelRotSpeed = vLong / CONFIG.WHEEL_RADIUS;
    carWheelMeshes.forEach((w, i) => {
        w.rotation.x -= wheelRotSpeed * dt;
    });

    // Steering wheel rotation (front wheels)
    const frontSteerAngle = car.steer * CONFIG.MAX_STEER_ANGLE;
    wheelFL_pivot.rotation.y = frontSteerAngle;
    wheelFR_pivot.rotation.y = frontSteerAngle;

    // Visual steering wheel in cabin
    if (steeringWheelMesh) {
        steeringWheelMesh.rotation.z = -car.steer * Math.PI * 0.7;
    }

    // Brake lights
    carTaillights.forEach(tl => {
        tl.material.emissiveIntensity = car.brake > 0.1 ? 3.0 : (STATE.world.time < 0.25 || STATE.world.time > 0.8 ? 1.5 : 0.5);
    });
}

function updateSuspension(car, dt) {
    const speed = Math.abs(car.speed);
    const baseY = 0.33;

    // Body pitch from acceleration/braking
    const accelSign = (STATE.keys['KeyW'] || STATE.keys['ArrowUp']) ? 1 : (STATE.keys['KeyS'] || STATE.keys['ArrowDown']) ? -1 : 0;
    const targetPitch = accelSign * 0.025 + (speed > 20 ? 0.01 : 0);
    car.pitch = lerp(car.pitch, targetPitch, dt * 4);

    // Body roll from lateral G
    const targetRoll = -car.lateralG * 0.08;
    car.roll = lerp(car.roll, targetRoll, dt * 5);

    // Heave (bump simulation from speed + noise)
    const bump = Math.sin(Date.now() * 0.003) * Math.min(speed / 30, 1) * 0.015;
    car.pos.y = lerp(car.pos.y, baseY + bump, dt * 15);

    // Wheel suspension offsets
    car.wheels.forEach((w, i) => {
        const targetOff = -bump * (i < 2 ? 1 : -1) * 0.5;
        w.suspOffset = lerp(w.suspOffset, targetOff, dt * 12);
        carWheelMeshes[i].position.y = w.suspOffset;
    });
}

function autoGearShift(car) {
    const speed = Math.abs(car.speedKmh);
    const thresholds = [0, 25, 50, 80, 110, 145, 200]; // km/h shift points

    let targetGear = 1;
    for (let g = thresholds.length - 1; g >= 1; g--) {
        if (speed >= thresholds[g]) { targetGear = g; break; }
    }
    targetGear = clamp(targetGear, 1, CONFIG.GEAR_RATIOS.length);

    if (targetGear !== car.gear) {
        car.gear = targetGear;
    }
}

/* ============================================================
   9. CAMERA SYSTEM
   ============================================================ */

let cameraTarget = new THREE.Vector3();
let cameraPos    = new THREE.Vector3();

function updateCamera(dt) {
    const car   = STATE.car;
    const cam   = STATE.camera;
    const mode  = cam.mode;

    // Car world direction vectors
    const forward = new THREE.Vector3(Math.sin(car.yaw), 0, Math.cos(car.yaw));
    const right   = new THREE.Vector3(Math.cos(car.yaw), 0, -Math.sin(car.yaw));
    const carPos  = car.pos.clone();

    if (mode === 0) {
        // ---- First Person (driver POV) ----
        const eyePos = carPos.clone()
            .add(forward.clone().multiplyScalar(0.4))
            .add(new THREE.Vector3(0.22, 1.2, 0))
            .add(right.clone().multiplyScalar(0.22));

        // Apply car pitch/roll to FP camera
        const pitchQuat = new THREE.Quaternion().setFromAxisAngle(right, car.pitch * 5);
        const rollQuat  = new THREE.Quaternion().setFromAxisAngle(forward, -car.roll * 3);
        const lookDir   = forward.clone().applyQuaternion(pitchQuat).applyQuaternion(rollQuat);

        cameraPos.lerp(eyePos, dt * 25);
        camera.position.copy(cameraPos);
        camera.lookAt(cameraPos.clone().add(lookDir.multiplyScalar(20)));

        // Show interior HUD elements
        document.getElementById('interior-hud').classList.remove('hidden');

    } else if (mode === 1) {
        // ---- Third Person ----
        document.getElementById('interior-hud').classList.add('hidden');

        // Camera follows behind and above
        const dist = cam.tpDist;
        const height = 3.5;
        const behindOffset = forward.clone().multiplyScalar(-dist);
        const targetPos = carPos.clone().add(behindOffset).add(new THREE.Vector3(0, height, 0));
        // Add slight speed-based distance
        const speedFactor = 1 + Math.abs(car.speedKmh) / 200;
        targetPos.add(behindOffset.multiplyScalar((speedFactor - 1) * 0.5));

        cameraPos.lerp(targetPos, dt * 7);
        camera.position.copy(cameraPos);
        cameraTarget.lerp(carPos.clone().add(new THREE.Vector3(0, 1.0, 0)), dt * 12);
        camera.lookAt(cameraTarget);

    } else if (mode === 2) {
        // ---- Hood Camera ----
        document.getElementById('interior-hud').classList.add('hidden');

        const hoodPos = carPos.clone()
            .add(forward.clone().multiplyScalar(1.5))
            .add(new THREE.Vector3(0, 0.9, 0));
        cameraPos.lerp(hoodPos, dt * 20);
        camera.position.copy(cameraPos);
        const lookTarget = carPos.clone().add(forward.clone().multiplyScalar(30));
        cameraTarget.lerp(lookTarget, dt * 15);
        camera.lookAt(cameraTarget);

    } else if (mode === 3) {
        // ---- Cinematic Camera ----
        document.getElementById('interior-hud').classList.add('hidden');

        cam.cinematicAngle += dt * 0.25;
        const radius = 18 + Math.sin(cam.cinematicAngle * 0.4) * 4;
        const height = 5 + Math.sin(cam.cinematicAngle * 0.3) * 3;
        const cx = carPos.x + Math.cos(cam.cinematicAngle) * radius;
        const cz = carPos.z + Math.sin(cam.cinematicAngle) * radius;

        cameraPos.lerp(new THREE.Vector3(cx, height, cz), dt * 2.5);
        camera.position.copy(cameraPos);
        cameraTarget.lerp(carPos.clone().add(new THREE.Vector3(0, 1, 0)), dt * 5);
        camera.lookAt(cameraTarget);
    }
}

/* ============================================================
   10. HUD — CANVAS GAUGES
   ============================================================ */

function drawSpeedometer() {
    const canvas = document.getElementById('speedo-canvas');
    const ctx    = canvas.getContext('2d');
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const r  = 88;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Background arc
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 0.75, Math.PI * 2.25);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 14;
    ctx.stroke();

    // Speed fill arc
    const maxKmh = 300;
    const speedFraction = Math.min(STATE.car.speedKmh / maxKmh, 1);
    const startAngle = Math.PI * 0.75;
    const sweepAngle = Math.PI * 1.5 * speedFraction;

    const grad = ctx.createLinearGradient(0, 0, canvas.width, 0);
    grad.addColorStop(0, '#00e5ff');
    grad.addColorStop(0.6, '#00ff88');
    grad.addColorStop(1, '#ff3d00');

    ctx.beginPath();
    ctx.arc(cx, cy, r, startAngle, startAngle + sweepAngle);
    ctx.strokeStyle = grad;
    ctx.lineWidth = 14;
    ctx.lineCap = 'round';
    ctx.stroke();

    // Tick marks
    for (let i = 0; i <= 12; i++) {
        const angle = Math.PI * 0.75 + (i / 12) * Math.PI * 1.5;
        const isLarge = i % 3 === 0;
        const innerR = isLarge ? r - 20 : r - 12;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(angle) * innerR, cy + Math.sin(angle) * innerR);
        ctx.lineTo(cx + Math.cos(angle) * (r - 8), cy + Math.sin(angle) * (r - 8));
        ctx.strokeStyle = 'rgba(255,255,255,0.5)';
        ctx.lineWidth = isLarge ? 2 : 1;
        ctx.stroke();

        if (isLarge) {
            const labelVal = (i / 12) * 300;
            const labelR = innerR - 14;
            ctx.fillStyle = 'rgba(255,255,255,0.6)';
            ctx.font = '9px Courier New';
            ctx.textAlign = 'center';
            ctx.textBaseline = 'middle';
            ctx.fillText(labelVal.toFixed(0), cx + Math.cos(angle) * labelR, cy + Math.sin(angle) * labelR);
        }
    }

    // Center label
    ctx.fillStyle = 'rgba(255,255,255,0.3)';
    ctx.font = '8px Courier New';
    ctx.textAlign = 'center';
    ctx.fillText('km/h', cx, cy + 32);

    // Update digital speed display
    document.getElementById('speed-val').textContent = Math.abs(STATE.car.speedKmh).toFixed(0);
}

function drawTachometer() {
    const canvas = document.getElementById('tacho-canvas');
    const ctx    = canvas.getContext('2d');
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const r  = 68;

    ctx.clearRect(0, 0, canvas.width, canvas.height);

    // Background
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 0.75, Math.PI * 2.25);
    ctx.strokeStyle = 'rgba(255,255,255,0.08)';
    ctx.lineWidth = 10;
    ctx.stroke();

    // RPM fill
    const rpmFrac = Math.min((STATE.car.rpm - CONFIG.IDLE_RPM) / (CONFIG.MAX_RPM - CONFIG.IDLE_RPM), 1);
    const redlineFrac = 0.8;

    // Green/red sections
    ctx.beginPath();
    ctx.arc(cx, cy, r, Math.PI * 0.75, Math.PI * 0.75 + Math.PI * 1.5 * Math.min(rpmFrac, redlineFrac));
    ctx.strokeStyle = '#00ff88';
    ctx.lineWidth = 10;
    ctx.lineCap = 'round';
    ctx.stroke();

    if (rpmFrac > redlineFrac) {
        ctx.beginPath();
        ctx.arc(cx, cy, r, Math.PI * 0.75 + Math.PI * 1.5 * redlineFrac, Math.PI * 0.75 + Math.PI * 1.5 * rpmFrac);
        ctx.strokeStyle = '#ff2200';
        ctx.lineWidth = 10;
        ctx.stroke();
    }

    // RPM value
    ctx.fillStyle = 'rgba(255,255,255,0.7)';
    ctx.font = 'bold 11px Courier New';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText((STATE.car.rpm / 1000).toFixed(1) + 'k', cx, cy - 5);
    ctx.font = '7px Courier New';
    ctx.fillStyle = 'rgba(255,255,255,0.35)';
    ctx.fillText('RPM', cx, cy + 9);

    // Gear display
    document.getElementById('gear-num').textContent = STATE.car.gear;
}

function drawSteeringWheelHUD() {
    const canvas = document.getElementById('steering-canvas');
    const ctx    = canvas.getContext('2d');
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const r  = 58;

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.save();
    ctx.translate(cx, cy);
    ctx.rotate(-STATE.car.steer * Math.PI * 0.6);

    ctx.beginPath();
    ctx.arc(0, 0, r, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(255,255,255,0.6)';
    ctx.lineWidth = 6;
    ctx.stroke();

    // Hub
    ctx.beginPath();
    ctx.arc(0, 0, 10, 0, Math.PI * 2);
    ctx.fillStyle = 'rgba(255,255,255,0.5)';
    ctx.fill();

    // Spokes
    for (let i = 0; i < 3; i++) {
        const a = (i / 3) * Math.PI * 2;
        ctx.beginPath();
        ctx.moveTo(Math.cos(a) * 10, Math.sin(a) * 10);
        ctx.lineTo(Math.cos(a) * r, Math.sin(a) * r);
        ctx.strokeStyle = 'rgba(255,255,255,0.6)';
        ctx.lineWidth = 4;
        ctx.stroke();
    }

    ctx.restore();
}

function drawMinimap() {
    const canvas = document.getElementById('minimap');
    const ctx    = canvas.getContext('2d');
    const W = canvas.width, H = canvas.height;
    const scale = W / CONFIG.CITY_SIZE;

    ctx.clearRect(0, 0, W, H);

    // Background
    ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.fillRect(0, 0, W, H);

    // Roads
    ctx.strokeStyle = 'rgba(255,255,255,0.2)';
    ctx.lineWidth = 2;
    roadNetwork.forEach(r => {
        const x1 = (r.x1 + CONFIG.CITY_SIZE/2) * scale;
        const z1 = (r.z1 + CONFIG.CITY_SIZE/2) * scale;
        const x2 = (r.x2 + CONFIG.CITY_SIZE/2) * scale;
        const z2 = (r.z2 + CONFIG.CITY_SIZE/2) * scale;
        ctx.beginPath();
        ctx.moveTo(x1, z1);
        ctx.lineTo(x2, z2);
        ctx.stroke();
    });

    // Traffic dots
    ctx.fillStyle = 'rgba(255,200,0,0.7)';
    STATE.world.traffic.forEach(t => {
        const tx = (t.group.position.x + CONFIG.CITY_SIZE/2) * scale;
        const tz = (t.group.position.z + CONFIG.CITY_SIZE/2) * scale;
        ctx.beginPath();
        ctx.arc(tx, tz, 2, 0, Math.PI * 2);
        ctx.fill();
    });

    // Player car
    const px = (STATE.car.pos.x + CONFIG.CITY_SIZE/2) * scale;
    const pz = (STATE.car.pos.z + CONFIG.CITY_SIZE/2) * scale;
    ctx.save();
    ctx.translate(px, pz);
    ctx.rotate(-STATE.car.yaw);
    ctx.fillStyle = '#00e5ff';
    ctx.beginPath();
    ctx.moveTo(0, -5);
    ctx.lineTo(3, 4);
    ctx.lineTo(-3, 4);
    ctx.closePath();
    ctx.fill();
    ctx.restore();

    // Border
    ctx.strokeStyle = 'rgba(0,229,255,0.3)';
    ctx.lineWidth = 1;
    ctx.strokeRect(0, 0, W, H);
}

function updateEngineStatusLights() {
    const car = STATE.car;

    // Engine light (always green when running)
    document.getElementById('dot-engine').className = 'status-dot active-green';

    // ABS: activates during hard braking at speed
    const absActive = car.brake > 0.7 && Math.abs(car.speedKmh) > 20;
    document.getElementById('dot-abs').className = 'status-dot ' + (absActive ? 'active-amber' : '');

    // TCS: traction control warning during wheelspin
    const tcsActive = car.rpm > CONFIG.MAX_RPM * 0.85;
    document.getElementById('dot-tcs').className = 'status-dot ' + (tcsActive ? 'active-amber' : '');
}

/* ============================================================
   11. INPUT HANDLING
   ============================================================ */

function initInput() {
    window.addEventListener('keydown', e => {
        STATE.keys[e.code] = true;

        // Camera switch
        if (e.code === 'KeyC') {
            STATE.camera.mode = (STATE.camera.mode + 1) % 4;
            document.getElementById('cam-name').textContent = STATE.camera.names[STATE.camera.mode];
            showNotification('Camera: ' + STATE.camera.names[STATE.camera.mode]);
        }

        // Toggle HUD
        if (e.code === 'KeyH') {
            STATE.hudVisible = !STATE.hudVisible;
            document.getElementById('hud').classList.toggle('hidden', !STATE.hudVisible);
        }

        e.preventDefault && ['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(e.code) && e.preventDefault();
    });

    window.addEventListener('keyup', e => {
        STATE.keys[e.code] = false;
    });

    // Mouse look for TP camera
    window.addEventListener('mousemove', e => {
        if (document.pointerLockElement && STATE.camera.mode === 1) {
            STATE.camera.tpYaw   += e.movementX * 0.003;
            STATE.camera.tpPitch  = clamp(STATE.camera.tpPitch + e.movementY * 0.003, 0.1, 1.2);
        }
    });

    document.addEventListener('click', () => {
        if (!document.pointerLockElement) {
            document.getElementById('game-canvas').requestPointerLock?.();
        }
    });
}

function toggleControls() {
    STATE.ctrlPanelOpen = !STATE.ctrlPanelOpen;
    const panel = document.getElementById('controls-panel');
    const rows = panel.querySelectorAll('.ctrl-row');
    rows.forEach(r => r.style.display = STATE.ctrlPanelOpen ? '' : 'none');
    document.getElementById('ctrl-toggle').textContent = STATE.ctrlPanelOpen ? 'HIDE' : 'SHOW';
}

function showNotification(msg, duration = 2500) {
    const el = document.getElementById('notification');
    el.textContent = msg;
    el.style.opacity = '1';
    clearTimeout(el._hideTimer);
    el._hideTimer = setTimeout(() => el.style.opacity = '0', duration);
}

/* ============================================================
   12. FPS COUNTER
   ============================================================ */

function updateFPS(dt) {
    const fps = Math.round(1 / dt);
    STATE.fpsBuffer.push(fps);
    if (STATE.fpsBuffer.length > 30) STATE.fpsBuffer.shift();
    const avgFPS = Math.round(STATE.fpsBuffer.reduce((a, b) => a + b) / STATE.fpsBuffer.length);
    document.getElementById('fps-counter').textContent = avgFPS + ' FPS';
}

/* ============================================================
   13. PARTICLE EFFECTS (tire smoke, exhaust)
   ============================================================ */

let smokeParticles = [];
const SMOKE_POOL = 80;

function initParticles() {
    const geo = new THREE.BufferGeometry();
    const positions = new Float32Array(SMOKE_POOL * 3);
    const sizes     = new Float32Array(SMOKE_POOL);
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geo.setAttribute('size',     new THREE.BufferAttribute(sizes, 1));

    const smokeMat = new THREE.PointsMaterial({
        color: 0xffffff,
        size: 0.8,
        transparent: true,
        opacity: 0.25,
        sizeAttenuation: true,
        depthWrite: false,
    });

    const points = new THREE.Points(geo, smokeMat);
    scene.add(points);

    for (let i = 0; i < SMOKE_POOL; i++) {
        smokeParticles.push({
            active: false,
            pos: new THREE.Vector3(),
            vel: new THREE.Vector3(),
            life: 0,
            maxLife: 1.5,
            idx: i,
        });
    }

    smokeParticles._geo = geo;
    smokeParticles._mat = smokeMat;
}

let _smokeTimer = 0;
function updateParticles(dt) {
    const geo = smokeParticles._geo;
    const positions = geo.attributes.position.array;
    const sizes     = geo.attributes.size.array;
    const car = STATE.car;

    _smokeTimer += dt;

    // Emit smoke when drifting
    if (car.isDrifting && Math.abs(car.speedKmh) > 10 && _smokeTimer > 0.05) {
        _smokeTimer = 0;
        // Find an inactive particle
        const p = smokeParticles.find(p => !p.active);
        if (p) {
            p.active = true;
            p.life   = 0;
            p.maxLife = 0.8 + Math.random() * 0.8;
            // Rear wheel positions
            const rearOff = new THREE.Vector3(
                (Math.random() - 0.5) * 1.6,
                0.3,
                -(1.35 + Math.random() * 0.3)
            );
            rearOff.applyEuler(new THREE.Euler(0, car.yaw, 0));
            p.pos.copy(car.pos).add(rearOff);
            p.vel.set(
                (Math.random() - 0.5) * 1.5,
                0.5 + Math.random(),
                (Math.random() - 0.5) * 1.5
            );
        }
    }

    // Update particles
    smokeParticles.forEach(p => {
        if (!p.active) {
            positions[p.idx * 3]     = 9999;
            positions[p.idx * 3 + 1] = 9999;
            positions[p.idx * 3 + 2] = 9999;
            sizes[p.idx] = 0;
            return;
        }
        p.life += dt;
        if (p.life >= p.maxLife) { p.active = false; return; }

        p.pos.x += p.vel.x * dt;
        p.pos.y += p.vel.y * dt;
        p.pos.z += p.vel.z * dt;
        p.vel.y += 0.3 * dt; // slight upward drift
        p.vel.x *= 0.98;
        p.vel.z *= 0.98;

        positions[p.idx * 3]     = p.pos.x;
        positions[p.idx * 3 + 1] = p.pos.y;
        positions[p.idx * 3 + 2] = p.pos.z;

        const lifeF = 1 - p.life / p.maxLife;
        sizes[p.idx] = lifeF * 2.5;
        smokeParticles._mat.opacity = 0.18;
    });

    geo.attributes.position.needsUpdate = true;
    geo.attributes.size.needsUpdate     = true;
}

/* ============================================================
   14. MISC SCENE ELEMENTS
   ============================================================ */

function addSceneryDetails() {
    // Stars (visible at night)
    const starCount = 2000;
    const starGeo   = new THREE.BufferGeometry();
    const starPos   = new Float32Array(starCount * 3);
    for (let i = 0; i < starCount; i++) {
        const theta = Math.random() * Math.PI * 2;
        const phi   = Math.acos(2 * Math.random() - 1);
        const r     = 450 + Math.random() * 40;
        starPos[i*3]   = r * Math.sin(phi) * Math.cos(theta);
        starPos[i*3+1] = Math.abs(r * Math.cos(phi)) + 20;
        starPos[i*3+2] = r * Math.sin(phi) * Math.sin(theta);
    }
    starGeo.setAttribute('position', new THREE.BufferAttribute(starPos, 3));
    const starMat = new THREE.PointsMaterial({ color: 0xffffff, size: 0.6, sizeAttenuation: true });
    const stars = new THREE.Points(starGeo, starMat);
    stars.userData.isStars = true;
    scene.add(stars);

    // Some decorative trees
    addTrees();
}

function addTrees() {
    const trunkMat = new THREE.MeshStandardMaterial({ color: 0x5c3a1e, roughness: 1 });
    const leafMat  = new THREE.MeshStandardMaterial({ color: 0x2d6a2d, roughness: 1 });
    const half     = CONFIG.CITY_SIZE / 2 - 8;

    for (let i = 0; i < 60; i++) {
        const x = (Math.random() - 0.5) * CONFIG.CITY_SIZE * 0.9;
        const z = (Math.random() - 0.5) * CONFIG.CITY_SIZE * 0.9;

        // Keep off main roads
        if (Math.abs(x % CONFIG.BLOCK_SIZE) < CONFIG.ROAD_WIDTH + 5 &&
            Math.abs(z % CONFIG.BLOCK_SIZE) < CONFIG.ROAD_WIDTH + 5) continue;

        const g    = new THREE.Group();
        const h    = 3 + Math.random() * 4;
        const trunk = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.18, h), trunkMat);
        trunk.position.y = h / 2;
        trunk.castShadow = true;
        g.add(trunk);

        const topH  = 2 + Math.random() * 3;
        const topR  = 1.5 + Math.random() * 1.5;
        const leafGeo = new THREE.ConeGeometry(topR, topH, 7);
        const leaf  = new THREE.Mesh(leafGeo, leafMat);
        leaf.position.y = h + topH / 2;
        leaf.castShadow = true;
        g.add(leaf);

        g.position.set(x, 0, z);
        scene.add(g);
    }
}

/* ============================================================
   15. MAIN LOOP
   ============================================================ */

let elapsed = 0;

function animate(timestamp) {
    requestAnimationFrame(animate);

    const dt = Math.min(clock.getDelta(), 0.05); // cap dt at 50ms
    elapsed += dt;
    STATE.frameCount++;

    // Update systems
    updateDayNight(dt);
    updateCarPhysics(dt);
    updateCamera(dt);
    updateTraffic(dt);
    STATE.world.pedestrians.forEach(p => updatePedestrianPos(p, dt));
    updateTrafficLights(elapsed);
    updateParticles(dt);
    updateCarLights();

    // Blink antenna lights
    scene.traverse(obj => {
        if (obj.userData.blinkOffset !== undefined && obj.isMesh) {
            const on = Math.sin(elapsed * 2 + obj.userData.blinkOffset) > 0;
            obj.material.color.setHex(on ? 0xff0000 : 0x330000);
        }
    });

    // Stars fade at day
    scene.traverse(obj => {
        if (obj.userData.isStars) {
            const dayFrac = Math.sin(STATE.world.time * Math.PI * 2 - Math.PI * 0.5) * 0.5 + 0.5;
            obj.material.opacity = Math.max(0, 1 - dayFrac * 1.5);
            obj.material.transparent = true;
        }
    });

    // HUD updates (every frame)
    if (STATE.hudVisible) {
        drawSpeedometer();
        drawTachometer();
        if (STATE.camera.mode === 0) drawSteeringWheelHUD();
        drawMinimap();
        updateEngineStatusLights();
        updateFPS(dt);

        // Drift indicator
        const driftEl = document.getElementById('drift-indicator');
        driftEl.classList.toggle('hidden', !STATE.car.isDrifting || Math.abs(STATE.car.speedKmh) < 15);

        // Weather display
        const timeOfDay = STATE.world.time;
        const weatherEl = document.getElementById('weather-display');
        if (timeOfDay < 0.25 || timeOfDay > 0.8) weatherEl.textContent = '🌙 NIGHT';
        else if (timeOfDay < 0.3 || timeOfDay > 0.7) weatherEl.textContent = '🌅 DUSK/DAWN';
        else weatherEl.textContent = '☀ CLEAR';
    }

    // Render
    if (composer) {
        composer.render();
    } else {
        renderer.render(scene, camera);
    }
}

/* ============================================================
   16. LOADING & INIT
   ============================================================ */

const LOAD_STEPS = [
    { msg: 'Initializing engine...',      pct: 5  },
    { msg: 'Loading Three.js renderer...',pct: 15 },
    { msg: 'Building world geometry...',  pct: 30 },
    { msg: 'Placing buildings...',        pct: 50 },
    { msg: 'Spawning traffic...',         pct: 65 },
    { msg: 'Adding pedestrians...',       pct: 75 },
    { msg: 'Assembling car model...',     pct: 85 },
    { msg: 'Setting up lighting...',      pct: 92 },
    { msg: 'Calibrating physics...',      pct: 97 },
    { msg: 'Ready!',                      pct: 100 },
];

function setLoadProgress(step) {
    const s = LOAD_STEPS[step];
    document.getElementById('loader-bar').style.width = s.pct + '%';
    document.getElementById('loader-status').textContent = s.msg;
}

async function init() {
    setLoadProgress(0);
    await tick();

    initRenderer();
    setLoadProgress(1);
    await tick();

    initLighting();
    setLoadProgress(2);
    await tick();

    initWorld();
    setLoadProgress(3);
    await tick();

    // Extra delay for buildings
    await tick();
    setLoadProgress(4);
    await tick();

    buildTrafficCars();
    setLoadProgress(5);
    await tick();

    buildPedestrians();
    setLoadProgress(6);
    await tick();

    buildCarModel();
    setLoadProgress(7);
    await tick();

    addSceneryDetails();
    setLoadProgress(8);
    await tick();

    initInput();
    setLoadProgress(9);
    await tick();

    // Hide loading screen
    const ls = document.getElementById('loading-screen');
    ls.style.opacity = '0';
    setTimeout(() => {
        ls.style.display = 'none';
        document.getElementById('hud').classList.remove('hidden');
        showNotification('Welcome to HYPERDRIVE 3D — Press WASD to drive!', 4000);
    }, 800);

    // Start render loop
    requestAnimationFrame(animate);
}

function tick() {
    return new Promise(r => setTimeout(r, 50));
}

/* ============================================================
   17. UTILITIES
   ============================================================ */

function lerp(a, b, t) { return a + (b - a) * Math.min(t, 1); }
function clamp(v, min, max) { return Math.max(min, Math.min(max, v)); }

/* ============================================================
   START
   ============================================================ */

window.addEventListener('load', init);
window.toggleControls = toggleControls; // expose to HTML onclick
