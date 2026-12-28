import * as THREE from 'three';

export class Ring {
    constructor(scene, x, z) {
        this.scene = scene;
        this.y = 5;
        const geo = new THREE.TorusGeometry(5, 1.5, 8, 24);
        const mat = new THREE.MeshStandardMaterial({ color: 0xffd700, emissive: 0xffaa00 });
        this.mesh = new THREE.Mesh(geo, mat);
        this.mesh.position.set(x, this.y, z);
        this.mesh.rotation.x = Math.PI / 2;
        scene.add(this.mesh);

        // Inner disc that grows with escape progress (0..1) to show the fill.
        const fillGeo = new THREE.CircleGeometry(1, 32);
        const fillMat = new THREE.MeshBasicMaterial({
            color: 0xffd700, transparent: true, opacity: 0.4,
            side: THREE.DoubleSide, depthWrite: false
        });
        this.fill = new THREE.Mesh(fillGeo, fillMat);
        this.fill.rotation.x = -Math.PI / 2;
        this.fill.position.set(x, this.y - 0.2, z);
        this.fill.scale.setScalar(0.001);
        this.fill.visible = false;
        scene.add(this.fill);
    }

    update(fill = 0) {
        this.mesh.rotation.z += 0.05;
        const f = Math.max(0, Math.min(1, fill));
        this.fill.visible = f > 0.001;
        if (this.fill.visible) this.fill.scale.setScalar(5 * f);
        this.mesh.material.emissiveIntensity = 1 + f * 1.5;
    }

    destroy() {
        this.scene.remove(this.mesh);
        this.scene.remove(this.fill);
    }
}
