import {
    CELL_SIZE,
    TANK_RADIUS,
    TURRET_RADIUS,
    WALL_THICKNESS,
    type WallRect,
} from "./types";


export interface GeneratedMaze {
    walls: WallRect[];
    tileCenters: { x: number; y: number }[];
    width: number;
    height: number;
}

export function generateMaze(cols: number, rows: number): GeneratedMaze {
    // true = wall exists
    const vWalls = Array.from({ length: rows }, () => Array(cols + 1).fill(true));
    const hWalls = Array.from({ length: rows + 1 }, () => Array(cols).fill(true));
    const visited = Array.from({ length: rows }, () => Array(cols).fill(false));

    const stack: [number, number][] = [[0, 0]];
    visited[0][0] = true;

    const dirs = [
        [0, -1],
        [1, 0],
        [0, 1],
        [-1, 0],
    ];

    while (stack.length > 0) {
        const [cx, cy] = stack[stack.length - 1];
        const neighbors = dirs
            .map(([dx, dy]) => [cx + dx, cy + dy] as [number, number])
            .filter(([nx, ny]) => nx >= 0 && nx < cols && ny >= 0 && ny < rows && !visited[ny][nx]);

        if (neighbors.length === 0) {
            stack.pop();
            continue;
        }

        const [nx, ny] = neighbors[Math.floor(Math.random() * neighbors.length)];
        if (nx === cx + 1) vWalls[cy][cx + 1] = false;
        else if (nx === cx - 1) vWalls[cy][cx] = false;
        else if (ny === cy + 1) hWalls[cy + 1][cx] = false;
        else if (ny === cy - 1) hWalls[cy][cx] = false;

        visited[ny][nx] = true;
        stack.push([nx, ny]);
    }

    // Open ~18% of interior walls to create flank routes and avoid dead-end camping
    for (let r = 0; r < rows; r++) {
        for (let c = 1; c < cols; c++) {
            if (vWalls[r][c] && Math.random() < 0.18) vWalls[r][c] = false;
        }
    }
    for (let r = 1; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            if (hWalls[r][c] && Math.random() < 0.18) hWalls[r][c] = false;
        }
    }

    const walls: WallRect[] = [];
    const half = WALL_THICKNESS / 2;

    for (let r = 0; r < rows; r++) {
        for (let c = 0; c <= cols; c++) {
            if (vWalls[r][c]) {
                walls.push({
                    x: c * CELL_SIZE - half,
                    y: r * CELL_SIZE - half,
                    w: WALL_THICKNESS,
                    h: CELL_SIZE + WALL_THICKNESS,
                });
            }
        }
    }

    for (let r = 0; r <= rows; r++) {
        for (let c = 0; c < cols; c++) {
            if (hWalls[r][c]) {
                walls.push({
                    x: c * CELL_SIZE - half,
                    y: r * CELL_SIZE - half,
                    w: CELL_SIZE + WALL_THICKNESS,
                    h: WALL_THICKNESS,
                });
            }
        }
    }

    const tileCenters: { x: number; y: number }[] = [];
    for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
            tileCenters.push({
                x: c * CELL_SIZE + CELL_SIZE / 2,
                y: r * CELL_SIZE + CELL_SIZE / 2,
            });
        }
    }

    return {
        walls,
        tileCenters,
        width: cols * CELL_SIZE,
        height: rows * CELL_SIZE,
    };
}

export function resolveTankCollision(
    pos: { x: number; y: number },
    walls: WallRect[],
    turrets: { x: number; y: number }[]
) {
    for (let pass = 0; pass < 2; pass++) {
        for (const w of walls) {
            const qx = Math.max(w.x, Math.min(pos.x, w.x + w.w));
            const qy = Math.max(w.y, Math.min(pos.y, w.y + w.h));
            const dx = pos.x - qx;
            const dy = pos.y - qy;
            const distSq = dx * dx + dy * dy;
            if (distSq < TANK_RADIUS * TANK_RADIUS) {
                const dist = Math.sqrt(distSq) || 0.001;
                const overlap = TANK_RADIUS - dist;
                pos.x += (dx / dist) * overlap;
                pos.y += (dy / dist) * overlap;
            }
        }

        const minDist = TANK_RADIUS + TURRET_RADIUS;
        for (const tu of turrets) {
            const dx = pos.x - tu.x;
            const dy = pos.y - tu.y;
            const distSq = dx * dx + dy * dy;
            if (distSq < minDist * minDist) {
                const dist = Math.sqrt(distSq) || 0.001;
                const overlap = minDist - dist;
                pos.x += (dx / dist) * overlap;
                pos.y += (dy / dist) * overlap;
            }
        }
    }
}

