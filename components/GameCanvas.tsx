
import React, { useRef, useEffect, useCallback, useState, MouseEvent, useMemo } from 'react';
import {
    GAME_WIDTH,
    GAME_HEIGHT,
    TILE_SIZE,
    GRAVITY,
    MAX_FALL_SPEED,
    SPRING_BOUNCE_MULTIPLIER,
    LADDER_CLIMB_SPEED,
    LADDER_HORIZONTAL_SPEED,
    WORLD_ICON,
} from '../constants';
import { THEMES } from '../palettes';
import type { GameMode, Assets, PlayerState, PixelData, PhysicsState, PlacedAsset, Asset, ColorTheme, AssetType, Level, EnemyState, PlayerAnimationState, EnemyAnimationState, PuddleState, FileSystemNode, FileExplorerMode, BadManState } from '../types';
import {
    initAudio, playJumpSound, playLandSound, playCollectSound, playDeathSound,
    playWinSound, playTeleportSound, playSpringSound, playDoorOpenSound, playPowerDownSound, playRetroClickSound, playRetroErrorSound, playRetroNavigateSound, playRetroPromptSound
} from '../sounds';
import { drawText, getTextWidth, RETRO_FONT_DATA } from '../font';
import { db, id, hashPassword, PROTECTED_FOLDER_PASSWORD_HASH } from '../instantDb';
import { generateSpritesheetPNG, parseSpritesheetPNG, SpritesheetMetadata } from '../spritesheetUtils';
import { generateWorldTextFile, parseWorldTextFile } from '../worldUtils';
import { updatePuddle } from './puddleUtils';
import { updateBadMan } from './badManUtils'; // Import Bad Man Logic
import { BAD_MAN_SPEED, BAD_MAN_JUMP_FORCE } from '../constants';

interface GameCanvasProps {
    mode: GameMode;
    assets: Assets;
    playerAsset: Asset;
    physics: PhysicsState;
    palette: string[];
    level: Level;
    levels: Level[];
    onCommitChanges: (changes: { x: number, y: number, assetId: string | null, rotation?: number }[]) => void;
    selectedAssetId: string;
    errorMessage: string | null;
    onPlayerStartChange: (x: number, y: number) => void;
    onMoveAsset: (assetIdToMove: string, newX: number, newY: number) => void;
    theme: string;
    onLevelComplete: () => void;
    isLastLevel: boolean;
    fileExplorerMode: FileExplorerMode;
    onCloseExplorer: () => void;
    onLoadAssets: (assets: Assets) => void;
    onLoadWorld?: (worldData: any) => void;
}

const EASE_DURATION_FRAMES = 30;
const PAUSE_DURATION_FRAMES = 12;
const MID_PAUSE_DURATION_FRAMES = 7;
const PUDDLE_SPEED = 0.5;
const PUDDLE_TURN_FRAMES = 20; // Time to change direction
const PUDDLE_DROP_FRAMES = 30; // Time to hang before dropping
const CORNER_CORRECTION = 4; // Pixels to allow for corner sliding (half a tile)

const easeInQuad = (t: number) => t * t;
const easeOutQuad = (t: number) => t * (2 - t);

const TARGET_FPS = 60;
const TIME_STEP = 1000 / TARGET_FPS;
const MAX_DELTA_TIME = 250;
const GAME_SPEED_MULTIPLIER = 0.75; // Slower game speed

// --- Retro File Explorer Constants & Types ---
const EXP_WIDTH = 160;
const EXP_HEIGHT = 100;
const EXP_OFFSET_X = (GAME_WIDTH - EXP_WIDTH) / 2;
const EXP_OFFSET_Y = (GAME_HEIGHT - EXP_HEIGHT) / 2;
const TITLE_BAR_HEIGHT = 11;
const ITEM_HEIGHT = 12;
const BUTTON_HEIGHT = 11;
const TEXT_START_X = 14;
const SCROLL_BAR_WIDTH = 7;
const WHITE = "#FFFFFF";
const LIGHT_GRAY = "#C0C0C0";
const DARK_GRAY = "#808080";
const BLACK = "#000000";

interface RetroFileItem {
    id: string;
    name: string;
    type: 'folder' | 'file' | 'world';
    parentId?: string | null;
    data?: string; // JSON assets data
    pngUrl?: string; // URL to the PNG spritesheet in InstantDB storage
    metadata?: SpritesheetMetadata; // Metadata for reconstructing assets from PNG
    createdAt?: number;
    isProtected?: boolean; // For view-only protection on folders
    levelsTextPath?: string; // Path to levels.txt for worlds
    spritesheetPngPath?: string; // Path to spritesheet.png for worlds
    spritesheetMetadata?: string; // JSON metadata for worlds
}

// ---

const useGameInput = () => {
    const keys = useRef({ left: false, right: false, up: false, down: false, space: false, backspace: false });
    useEffect(() => {
        const handleKey = (e: KeyboardEvent, isDown: boolean) => {
            if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
            switch (e.code) {
                case 'ArrowLeft': case 'KeyA': keys.current.left = isDown; break;
                case 'ArrowRight': case 'KeyD': keys.current.right = isDown; break;
                case 'ArrowUp': case 'KeyW': keys.current.up = isDown; break;
                case 'ArrowDown': case 'KeyS': keys.current.down = isDown; break;
                case 'Space': keys.current.space = isDown; if (isDown) e.preventDefault(); break;
                case 'Backspace': case 'Delete': keys.current.backspace = isDown; if (isDown) e.preventDefault(); break;
            }
        };
        const down = (e: KeyboardEvent) => handleKey(e, true);
        const up = (e: KeyboardEvent) => handleKey(e, false);
        window.addEventListener('keydown', down);
        window.addEventListener('keyup', up);
        return () => { window.removeEventListener('keydown', down); window.removeEventListener('keyup', up); };
    }, []);
    return keys.current;
};

const isAssetMovable = (asset: Asset | undefined): boolean => {
    if (!asset) return false;
    return asset.type !== 'PLATFORM' && asset.type !== 'LADDER';
};

const getSpriteForState = (asset: Asset, animationState: string, animationFrame: number): PixelData => {
    const anims = asset.animations;
    let animData: PixelData[] | undefined;
    if (anims) {
        animData = anims[animationState];
    }
    if (!animData || animData.length === 0) animData = [asset.data];
    const frameIndex = animationFrame % animData.length;
    return animData[frameIndex];
}

const getSourceCoordinates = (x: number, y: number, rotation: number, width: number, height: number) => {
    // Inverse mapping for rotation on 8x8 grid (0-7 index)
    const s = width - 1;
    switch (rotation) {
        case 90: return { x: y, y: s - x };
        case 180: return { x: s - x, y: s - y };
        case 270: return { x: s - y, y: x };
        default: return { x, y };
    }
}

const checkPixelCollision = (
    asset1: Asset,
    state1: { x: number; y: number; animationState: string; animationFrame: number; facingDirection: -1 | 1 },
    asset2: Asset,
    state2: { x: number; y: number; animationState?: string; animationFrame?: number; facingDirection?: -1 | 1, rotation?: number }
): boolean => {
    // 1. Fast AABB Check
    if (state1.x >= state2.x + TILE_SIZE || state1.x + TILE_SIZE <= state2.x ||
        state1.y >= state2.y + TILE_SIZE || state1.y + TILE_SIZE <= state2.y) {
        return false;
    }

    // 2. Pixel Perfect Check
    const sprite1 = getSpriteForState(asset1, state1.animationState, state1.animationFrame);
    const sprite2 = getSpriteForState(asset2, state2.animationState || 'IDLE', state2.animationFrame || 0);

    const xMin = Math.max(state1.x, state2.x);
    const xMax = Math.min(state1.x + TILE_SIZE, state2.x + TILE_SIZE);
    const yMin = Math.max(state1.y, state2.y);
    const yMax = Math.min(state1.y + TILE_SIZE, state2.y + TILE_SIZE);

    let overlapPixels = 0;

    for (let y = yMin; y < yMax; y++) {
        for (let x = xMin; x < xMax; x++) {
            // -- Player Pixel (Asset 1) --
            let localX1 = Math.floor(x - state1.x);
            let localY1 = Math.floor(y - state1.y);

            // Handle Horizontal Flip
            if (state1.facingDirection === -1) {
                localX1 = (TILE_SIZE - 1) - localX1;
            }

            if (localX1 < 0 || localX1 >= TILE_SIZE || localY1 < 0 || localY1 >= TILE_SIZE) continue;
            const p1 = sprite1[localY1][localX1];

            if (p1 === 0) continue; // Player pixel is transparent

            // -- Enemy/Hazard Pixel (Asset 2) --
            let localX2 = Math.floor(x - state2.x);
            let localY2 = Math.floor(y - state2.y);

            // Handle Rotation (Puddles)
            if (state2.rotation) {
                const rotated = getSourceCoordinates(localX2, localY2, state2.rotation, TILE_SIZE, TILE_SIZE);
                localX2 = rotated.x;
                localY2 = rotated.y;
            }

            // Handle Horizontal Flip (Enemies)
            if (state2.facingDirection === -1) {
                localX2 = (TILE_SIZE - 1) - localX2;
            }

            if (localX2 < 0 || localX2 >= TILE_SIZE || localY2 < 0 || localY2 >= TILE_SIZE) continue;
            const p2 = sprite2[localY2][localX2];

            if (p2 !== 0) {
                overlapPixels++;
                // Forgive 1 pixel of overlap (grazing)
                if (overlapPixels > 1) return true;
            }
        }
    }

    return false;
};

// --- Puddle AI: Graph-based Navigation ---


// --- Optimized Spatial Grid Types ---
const TILES_X = GAME_WIDTH / TILE_SIZE;
const TILES_Y = GAME_HEIGHT / TILE_SIZE;
type SpatialGrid = (PlacedAsset[] | undefined)[];

const getGridIndex = (gx: number, gy: number): number => {
    if (gx < 0 || gx >= TILES_X || gy < 0 || gy >= TILES_Y) return -1;
    return gy * TILES_X + gx;
};



const GameCanvas: React.FC<GameCanvasProps> = ({ mode, assets, playerAsset, physics, palette, level, levels, onCommitChanges, selectedAssetId, errorMessage, onPlayerStartChange, onMoveAsset, theme, onLevelComplete, isLastLevel, fileExplorerMode, onCloseExplorer, onLoadAssets, onLoadWorld }) => {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const rotateIconRef = useRef<HTMLImageElement | null>(null);
    const containerRef = useRef<HTMLDivElement>(null);
    const animationFrameId = useRef<number>();
    const gameLoopFrameCount = useRef(0);
    const prevMode = useRef(mode);
    const [localLevelData, setLocalLevelData] = useState<PlacedAsset[]>(level.levelData);
    const pressedButtonRef = useRef<{ name: string, pressTime: number } | null>(null);

    const lastFrameTime = useRef<number>(0);
    const accumulator = useRef<number>(0);

    // Helper to get the correct preview sprite for assets
    // This ensures that for animated assets (Player, Slime, Puddle), we show the first frame of their main animation
    // instead of the static 'data' which might be outdated or default.
    const getPreviewSprite = useCallback((asset: Asset | undefined): PixelData => {
        if (!asset) return Array(TILE_SIZE).fill(0).map(() => Array(TILE_SIZE).fill(0));

        if (asset.type === 'PLAYER' && asset.animations?.IDLE?.[0]) {
            return asset.animations.IDLE[0];
        } else if ((asset.type === 'SLIME' || asset.type === 'PUDDLE') && asset.animations?.WALKING?.[0]) {
            return asset.animations.WALKING[0];
        }

        return asset.data;
    }, []);

    useEffect(() => { setLocalLevelData(level.levelData); }, [level.levelData]);

    // Preload the rotate icon image
    useEffect(() => {
        const img = new Image();
        img.src = '/R-icon.png';
        img.onload = () => {
            rotateIconRef.current = img;
        };
        img.onerror = () => {
            console.warn('Failed to load rotate icon image');
        };
    }, []);

    const [mousePos, setMousePos] = useState<{ x: number, y: number } | null>(null);
    const [dragState, setDragState] = useState<{ asset: PlacedAsset, isPlayer: boolean, offsetX: number, offsetY: number } | null>(null);
    const [editSquarePos, setEditSquarePos] = useState(level.playerStartPos);

    const [levelDuringAction, setLevelDuringAction] = useState<PlacedAsset[] | null>(null);
    const affectedCoordsInAction = useRef<Set<string>>(new Set());

    const [puddleRotation, setPuddleRotation] = useState<number>(0); // 0=top, 90=right, 180=bottom, 270=left
    const editorActionState = useRef<'none' | 'drawing' | 'erasing' | 'movingAsset'>('none');
    const keyboardStrokeRef = useRef<{ x: number, y: number, assetId: string | null }[] | null>(null);
    const mouseDownInfo = useRef<{ time: number, x: number, y: number, asset: PlacedAsset | null } | null>(null);

    const [gameState, setGameState] = useState<'playing' | 'dead' | 'won'>('playing');
    const [isFontLoaded, setIsFontLoaded] = useState(false);
    const enemyStatesRef = useRef<EnemyState[]>([]);
    const puddleStatesRef = useRef<PuddleState[]>([]);
    const badManStatesRef = useRef<BadManState[]>([]);
    const teleporterHistoryRef = useRef<{ id: string, exitId: string, entryTime: number }[]>([]);
    const prevInput = useRef({ left: false, right: false, up: false, down: false, space: false, backspace: false });

    const themeInfo: Partial<ColorTheme> = THEMES[theme] || {};

    const playerRef = useRef<PlayerState>({
        x: level.playerStartPos.x, y: level.playerStartPos.y, vx: 0, vy: 0, onGround: false, isClimbing: false,
        currentLadderId: null, targetX: null, targetY: null, teleportCooldown: 0, jumpCooldown: 0,
        ladderSwitchCooldown: 0, ladderGrabCooldown: 0, ladderSidewaysCooldown: 0, collisionDisabledCooldown: 0, isSwitchingLadders: false,
        isDetaching: false, isDismounting: false, justDismountedCooldown: 0, switchVerticalDirection: 0,
        width: TILE_SIZE, height: TILE_SIZE, dying: 0, isDead: false, isInvincible: false,
        hasWon: false, wasTouchingHazard: false, hasKey: false, isSpikeImmune: false, spikeImmuneCooldown: 0, lastTeleporterId: null,
        animationState: 'IDLE', animationFrame: 0, facingDirection: 1, coyoteTime: 0, jumpBuffer: 0,
        state: 'IDLE', remainderX: 0, remainderY: 0, ladderExitTimer: 0, ladderExitDirection: 0,
        transitionStartX: 0, transitionTargetX: null, transitionBypassPlatformY: null, fallStartY: 0,
    });

    const wasOnGroundRef = useRef(playerRef.current.onGround);
    const wasClimbingRef = useRef(playerRef.current.isClimbing);
    const input = useGameInput();

    // --- SPRITE CACHING OPTIMIZATION ---
    // Cache for rendered sprites to avoid expensive fillRect ops every frame
    // WeakMap key: PixelData (object ref), Value: Map<ColorPaletteFallback | 'default', HTMLCanvasElement>
    // Since WeakMap can't take strings as composite keys effectively with primitives, we use a slightly different approach.
    // We recreate the cache when the palette changes.
    const spriteCacheRef = useRef<WeakMap<PixelData, HTMLCanvasElement>>(new WeakMap());

    // Clear cache when palette changes by creating a new WeakMap
    useEffect(() => {
        spriteCacheRef.current = new WeakMap();
    }, [palette]);


    // Track collected items immediately to prevent repeated sound plays and delayed visual removal
    const collectedItemsRef = useRef<Set<string>>(new Set());

    // --- Retro File Explorer State ---
    const [explorerState, setExplorerState] = useState({
        isOpen: false,
        currentFolderId: null as string | null, // null is root
        scrollOffset: 0,
        isCreatingFolder: false,
        isCreatingFile: false,
        newFolderName: "",
        newFileName: "",
        cursorVisible: true,
        selectedIndex: null as number | null,
        message: null as string | null,
        confirmAction: null as 'DELETE' | 'OVERWRITE' | null,
        passwordPrompt: false,
        passwordInput: "",
        pendingAction: null as (() => Promise<void>) | null,
    });

    // InstantDB Query for folders, spritesheets, and worlds
    const { isLoading: dbLoading, error: dbError, data: dbData } = db.useQuery({
        folders: {},
        spritesheets: {},
        worlds: {},
    });

    // Computed explorer items from InstantDB data
    const explorerItems = useMemo(() => {
        try {
            if (dbLoading || !dbData) return [];

            const folders = dbData.folders || [];
            const spritesheets = dbData.spritesheets || [];
            const worlds = dbData.worlds || [];

            // Debug logging
            console.log('InstantDB Data:', { folders, spritesheets, worlds, currentFolderId: explorerState.currentFolderId });

            const items: RetroFileItem[] = [];

            // Add parent navigation if not at root
            if (explorerState.currentFolderId !== null) {
                const currentFolder = folders.find((f: any) => f.id === explorerState.currentFolderId);
                items.push({
                    id: 'parent',
                    name: '..',
                    type: 'folder',
                    parentId: currentFolder?.parentId || null,
                    createdAt: 0
                });
            }

            // Add folders in current directory
            const childFolders = folders
                .filter((folder: any) => {
                    const folderParentId = folder.parentId || null;
                    if (explorerState.currentFolderId === null) return folderParentId === null;
                    return folderParentId === explorerState.currentFolderId;
                })
                .map((folder: any) => ({
                    id: folder.id,
                    name: folder.name || "Untitled",
                    type: 'folder' as const,
                    parentId: folder.parentId || null,
                    createdAt: folder.createdAt,
                    isProtected: folder.isProtected || false,
                }));

            // Add spritesheets in current directory
            const childFiles = spritesheets
                .filter((sheet: any) => {
                    const sheetFolderId = sheet.folderId || null;
                    if (explorerState.currentFolderId === null) return sheetFolderId === null;
                    return sheetFolderId === explorerState.currentFolderId;
                })
                .map((sheet: any) => ({
                    id: sheet.id,
                    name: sheet.name || "Untitled",
                    type: 'file' as const,
                    parentId: sheet.folderId || null,
                    createdAt: sheet.createdAt,
                    data: sheet.assetsJson,
                    pngUrl: sheet.pngPath,
                }));

            // Add worlds in current directory
            const childWorlds = worlds
                .filter((world: any) => {
                    const worldFolderId = world.folderId || null;
                    if (explorerState.currentFolderId === null) return worldFolderId === null;
                    return worldFolderId === explorerState.currentFolderId;
                })
                .map((world: any) => ({
                    id: world.id,
                    name: world.name || "Untitled",
                    type: 'world' as const,
                    parentId: world.folderId || null,
                    createdAt: world.createdAt,
                    levelsTextPath: world.levelsTextPath,
                    spritesheetPngPath: world.spritesheetPngPath,
                    spritesheetMetadata: world.spritesheetMetadata,
                }));

            // Sort: folders first, worlds, then spritesheets, then by name
            const children = [...childFolders, ...childWorlds, ...childFiles].sort((a, b) => {
                if (a.type !== b.type) {
                    const typeOrder = { folder: 0, world: 1, file: 2 };
                    return typeOrder[a.type as keyof typeof typeOrder] - typeOrder[b.type as keyof typeof typeOrder];
                }
                return (a.name || "").localeCompare(b.name || "");
            });

            return [...items, ...children];
        } catch (e) {
            console.error("Error computing explorer items", e);
            return [];
        }
    }, [dbLoading, dbData, explorerState.currentFolderId]);

    useEffect(() => {
        setExplorerState(prev => {
            const isOpen = !!fileExplorerMode;
            if (!isOpen) {
                return {
                    ...prev,
                    isOpen,
                    isCreatingFolder: false,
                    isCreatingFile: false,
                    newFolderName: "",
                    newFileName: "",
                    message: null,
                    selectedIndex: null,
                    confirmAction: null
                };
            }
            return { ...prev, isOpen };
        });
    }, [fileExplorerMode]);

    useEffect(() => {
        if (canvasRef.current) {
            canvasRef.current.style.cursor = fileExplorerMode ? 'none' : 'crosshair';
        }
    }, [fileExplorerMode]);

    useEffect(() => {
        const blinkInterval = setInterval(() => {
            setExplorerState(prev => {
                if (prev.isCreatingFolder || prev.isCreatingFile) {
                    return { ...prev, cursorVisible: !prev.cursorVisible };
                }
                return prev;
            });
        }, 400);
        return () => clearInterval(blinkInterval);
    }, []);

    useEffect(() => {
        document.fonts.load('2.5rem "Press Start 2P"').then(() => {
            setIsFontLoaded(true);
        }).catch(console.error);
    }, []);

    const currentLevelForMemo = mode === 'PLAY' ? localLevelData : level.levelData;

    // Collision mask type for platform collisions
    type CollisionMask = boolean[][];

    const { spatialGrid, memoizedTeleporters, platformPositions, collisionMaskCache } = useMemo(() => {
        // FLAT GRID ARRAY OPTIMIZATION
        const grid: SpatialGrid = new Array(TILES_X * TILES_Y);
        const teleporters: PlacedAsset[] = [];
        const platPositions = new Set<string>();
        const solidPlatformList: PlacedAsset[] = [];

        // First pass: build grid, collect platforms, teleporters
        for (const pAsset of currentLevelForMemo) {
            const gridX = Math.floor(pAsset.x / TILE_SIZE);
            const gridY = Math.floor(pAsset.y / TILE_SIZE);

            // Bounds check
            if (gridX >= 0 && gridX < TILES_X && gridY >= 0 && gridY < TILES_Y) {
                const idx = gridY * TILES_X + gridX;
                if (!grid[idx]) {
                    grid[idx] = [];
                }
                grid[idx]!.push(pAsset);
            }


            if (assets[pAsset.assetId]?.type === 'TELEPORTER') {
                teleporters.push(pAsset);
            }

            // Collect solid platforms for collision mask generation
            const assetType = assets[pAsset.assetId]?.type;
            if (assetType === 'PLATFORM' || assetType === 'DOOR') {
                platPositions.add(`${pAsset.x},${pAsset.y}`);
                solidPlatformList.push(pAsset);
            }
        }

        // Helper to check for neighbor platform
        const hasNeighbor = (x: number, y: number): boolean => platPositions.has(`${x},${y}`);

        // Generate collision mask for a platform based on neighbors
        const generateMask = (platformX: number, platformY: number): CollisionMask => {
            const mask: CollisionMask = Array.from({ length: TILE_SIZE }, () =>
                Array.from({ length: TILE_SIZE }, () => true)
            );

            const hasLeft = hasNeighbor(platformX - TILE_SIZE, platformY);
            const hasRight = hasNeighbor(platformX + TILE_SIZE, platformY);
            const hasTop = hasNeighbor(platformX, platformY - TILE_SIZE);
            const hasBottom = hasNeighbor(platformX, platformY + TILE_SIZE);

            // Round top-left corner if no top AND no left neighbors
            if (!hasTop && !hasLeft) {
                mask[0][0] = false; mask[0][1] = false; mask[1][0] = false;
            }
            // Round top-right corner
            if (!hasTop && !hasRight) {
                mask[0][7] = false; mask[0][6] = false; mask[1][7] = false;
            }
            // Round bottom-left corner
            if (!hasBottom && !hasLeft) {
                mask[7][0] = false; mask[7][1] = false; mask[6][0] = false;
            }
            // Round bottom-right corner
            if (!hasBottom && !hasRight) {
                mask[7][7] = false; mask[7][6] = false; mask[6][7] = false;
            }
            // Remove leftmost column if no left neighbor
            if (!hasLeft) {
                for (let y = 0; y < TILE_SIZE; y++) mask[y][0] = false;
            }
            // Remove rightmost column if no right neighbor
            if (!hasRight) {
                for (let y = 0; y < TILE_SIZE; y++) mask[y][7] = false;
            }
            return mask;
        };

        // Second pass: generate collision masks for all platforms
        const maskCache = new Map<string, CollisionMask>();
        for (const p of solidPlatformList) {
            const key = `${p.x},${p.y}`;
            maskCache.set(key, generateMask(p.x, p.y));
        }

        return { spatialGrid: grid, memoizedTeleporters: teleporters, platformPositions: platPositions, collisionMaskCache: maskCache };
    }, [currentLevelForMemo, assets]);

    const ladderCoords = useMemo(() => {
        return new Set(localLevelData.filter(p => assets[p.assetId]?.type === 'LADDER').map(l => `${l.x},${l.y}`));
    }, [localLevelData, assets]);

    const drawSprite = useCallback((ctx: CanvasRenderingContext2D, spriteData: PixelData, dx: number, dy: number, options: { opacity?: number, flipH?: boolean, rotate?: number, overrideColor?: string } = {}) => {
        const { opacity = 1, flipH = false, rotate = 0, overrideColor } = options;
        ctx.globalAlpha = opacity;

        const floorDx = Math.floor(dx);
        const floorDy = Math.floor(dy);

        ctx.save();
        ctx.translate(floorDx + TILE_SIZE / 2, floorDy + TILE_SIZE / 2);
        if (rotate !== 0) ctx.rotate((rotate * Math.PI) / 180);
        if (flipH) ctx.scale(-1, 1);
        ctx.translate(-(floorDx + TILE_SIZE / 2), -(floorDy + TILE_SIZE / 2));

        // OPTIMIZED RENDERING: Cache sprites to offscreen canvas
        // Only use cache if no strictly custom override color (unless 'retro' style which is standard enough)
        // For simplicity, we skip caching for arbitrary overrideColor strings that are not 'retro'
        const useCache = !overrideColor;

        if (useCache) {
            let cachedCanvas = spriteCacheRef.current.get(spriteData);
            if (!cachedCanvas) {
                // Generate cache
                cachedCanvas = document.createElement('canvas');
                cachedCanvas.width = TILE_SIZE;
                cachedCanvas.height = TILE_SIZE;
                const cCtx = cachedCanvas.getContext('2d')!;

                // Draw pixels to cached canvas
                for (let y = 0; y < TILE_SIZE; y++) {
                    for (let x = 0; x < TILE_SIZE; x++) {
                        const colorIndex = spriteData[y][x];
                        if (colorIndex > 0) {
                            cCtx.fillStyle = palette[colorIndex];
                            cCtx.fillRect(x, y, 1, 1);
                        }
                    }
                }
                spriteCacheRef.current.set(spriteData, cachedCanvas);
            }
            ctx.drawImage(cachedCanvas, floorDx, floorDy);
        } else {
            // Fallback for custom colors or uncached
            for (let y = 0; y < TILE_SIZE; y++) {
                for (let x = 0; x < TILE_SIZE; x++) {
                    const colorIndex = spriteData[y][x];
                    if (colorIndex > 0) {
                        if (overrideColor) {
                            ctx.fillStyle = overrideColor;
                        } else if (overrideColor === 'retro') {
                            if (colorIndex === 1) ctx.fillStyle = BLACK;
                            else if (colorIndex === 4) ctx.fillStyle = WHITE;
                            else if (colorIndex === 11) ctx.fillStyle = LIGHT_GRAY;
                            else ctx.fillStyle = palette[colorIndex];
                        } else {
                            ctx.fillStyle = palette[colorIndex];
                        }
                        ctx.fillRect(x, y, 1, 1);
                    }
                }
            }
        }

        ctx.restore();
        ctx.globalAlpha = 1;
    }, [palette]);

    const commitAction = useCallback((changes: { x: number, y: number, assetId: string | null }[]) => {
        if (changes.length > 0) onCommitChanges(changes);
    }, [onCommitChanges]);

    // --- Retro File Explorer Render Helpers ---
    const setRetroPixel = (ctx: CanvasRenderingContext2D, x: number, y: number, color: string) => {
        ctx.fillStyle = color;
        ctx.fillRect(Math.floor(x), Math.floor(y), 1, 1);
    };
    const drawRetroRect = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, color: string) => {
        ctx.fillStyle = color;
        ctx.fillRect(Math.floor(x), Math.floor(y), Math.floor(w), Math.floor(h));
    };
    const drawRetroChar = (ctx: CanvasRenderingContext2D, char: string, x: number, y: number, color: string) => {
        const pattern = RETRO_FONT_DATA[(char || ' ').toUpperCase()] || RETRO_FONT_DATA[' '];
        if (!pattern) return;
        for (let py = 0; py < 5; py++) {
            for (let px = 0; px < 5; px++) {
                if (pattern[py * 5 + px]) setRetroPixel(ctx, x + px, y + py, color);
            }
        }
    };
    const drawRetroText = (ctx: CanvasRenderingContext2D, text: string, x: number, y: number, color: string, maxWidth?: number) => {
        let cx = x;
        const charWidth = 6;
        for (let i = 0; i < text.length; i++) {
            if (maxWidth && cx + charWidth > x + maxWidth) break;
            drawRetroChar(ctx, text[i], cx, y, color);
            cx += charWidth;
        }
    };
    const drawRetroFolderIcon = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
        drawRetroRect(ctx, x, y, 3, 1, BLACK);
        drawRetroRect(ctx, x, y + 1, 7, 1, BLACK);
        drawRetroRect(ctx, x, y + 6, 7, 1, BLACK);
        drawRetroRect(ctx, x, y + 1, 1, 6, BLACK);
        drawRetroRect(ctx, x + 6, y + 1, 1, 6, BLACK);
        drawRetroRect(ctx, x + 1, y + 2, 5, 4, LIGHT_GRAY);
    };
    const drawRetroFileIcon = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
        drawRetroRect(ctx, x + 1, y, 4, 1, BLACK);
        drawRetroRect(ctx, x + 1, y, 1, 7, BLACK);
        drawRetroRect(ctx, x + 5, y + 2, 1, 5, BLACK);
        drawRetroRect(ctx, x + 1, y + 6, 5, 1, BLACK);
        drawRetroRect(ctx, x + 5, y, 1, 1, BLACK);
        drawRetroRect(ctx, x + 5, y + 1, 1, 1, DARK_GRAY);
        drawRetroRect(ctx, x + 6, y + 1, 1, 1, BLACK);
        drawRetroRect(ctx, x + 6, y + 2, 1, 1, BLACK);
        drawRetroRect(ctx, x + 2, y + 1, 3, 5, WHITE);
        drawRetroRect(ctx, x + 2, y + 2, 3, 1, LIGHT_GRAY);
        drawRetroRect(ctx, x + 2, y + 4, 3, 1, LIGHT_GRAY);
    };
    const drawRetroWorldIcon = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
        // Draw world icon using colors: blue ocean (8) and green land (10)
        const iconPalette = ['#00000000', '#000000', '#5DF4F4', '#004848', '#FFFFFF', '#F45D5D', '#F4A460', '#F4F45D', '#5D5DF4', '#F45DF4', '#5DF45D', '#A0A0A0', '#505050', '#333c57', '#800000', '#008000'];
        // Draw a simple globe using the WORLD_ICON pixel data
        for (let py = 0; py < 8; py++) {
            for (let px = 0; px < 8; px++) {
                const colorIdx = WORLD_ICON[py][px];
                if (colorIdx > 0) {
                    const color = iconPalette[colorIdx] || WHITE;
                    drawRetroRect(ctx, x + px, y + py, 1, 1, color);
                }
            }
        }
    };
    const isButtonPressed = (buttonName: string): boolean => {
        if (!pressedButtonRef.current) return false;
        if (pressedButtonRef.current.name !== buttonName) return false;
        const elapsed = Date.now() - pressedButtonRef.current.pressTime;
        if (elapsed > 200) {
            pressedButtonRef.current = null;
            return false;
        }
        return true;
    };

    const drawRetroButton = (ctx: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, text: string, isPressed: boolean = false, isDisabled: boolean = false) => {
        const bgColor = isDisabled ? '#999999' : LIGHT_GRAY;
        drawRetroRect(ctx, x, y, w, h, bgColor);
        if (!isDisabled && isPressed) {
            // Pressed state: swap highlights and shadows
            drawRetroRect(ctx, x, y, w, 1, DARK_GRAY);
            drawRetroRect(ctx, x, y, 1, h, DARK_GRAY);
            drawRetroRect(ctx, x, y + h - 1, w, 1, WHITE);
            drawRetroRect(ctx, x + w - 1, y, 1, h, WHITE);
        } else {
            // Normal state
            drawRetroRect(ctx, x, y, w, 1, isDisabled ? '#666666' : WHITE);
            drawRetroRect(ctx, x, y, 1, h, isDisabled ? '#666666' : WHITE);
            drawRetroRect(ctx, x, y + h - 1, w, 1, isDisabled ? '#CCCCCC' : DARK_GRAY);
            drawRetroRect(ctx, x + w - 1, y, 1, h, isDisabled ? '#CCCCCC' : DARK_GRAY);
        }
        const textWidth = text.length * 6;
        const textX = x + Math.floor((w - textWidth) / 2) + (!isDisabled && isPressed ? 1 : 0);
        const textY = y + Math.floor((h - 5) / 2) + (!isDisabled && isPressed ? 1 : 0);
        drawRetroText(ctx, text, textX, textY, isDisabled ? '#666666' : BLACK);
    };
    const drawRetroCloseButton = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
        drawRetroRect(ctx, x, y, 9, 9, LIGHT_GRAY);
        drawRetroRect(ctx, x, y, 9, 1, WHITE);
        drawRetroRect(ctx, x, y, 1, 9, WHITE);
        drawRetroRect(ctx, x, y + 8, 9, 1, DARK_GRAY);
        drawRetroRect(ctx, x + 8, y, 1, 9, DARK_GRAY);
        // X pattern
        setRetroPixel(ctx, x + 2, y + 2, BLACK); setRetroPixel(ctx, x + 3, y + 3, BLACK);
        setRetroPixel(ctx, x + 4, y + 4, BLACK); setRetroPixel(ctx, x + 5, y + 5, BLACK);
        setRetroPixel(ctx, x + 6, y + 6, BLACK); setRetroPixel(ctx, x + 6, y + 2, BLACK);
        setRetroPixel(ctx, x + 5, y + 3, BLACK); setRetroPixel(ctx, x + 3, y + 5, BLACK);
        setRetroPixel(ctx, x + 2, y + 6, BLACK);
    };
    const drawRotateIcon = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
        // Try to draw the loaded image, fall back to drawn icon if not loaded
        if (rotateIconRef.current && rotateIconRef.current.complete) {
            ctx.drawImage(rotateIconRef.current, x, y, 8, 8);
        } else {
            // Fallback: draw a bent arrow icon (rotate symbol)
            ctx.strokeStyle = '#000000';
            ctx.lineWidth = 1;
            ctx.fillStyle = '#CCCCCC';
            // Draw small square background
            ctx.fillRect(x, y, 8, 8);
            ctx.strokeRect(x, y, 8, 8);
            // Draw curved arrow
            ctx.beginPath();
            ctx.arc(x + 4, y + 4, 2.5, 0, 1.5 * Math.PI); // Arc from bottom-right to top-left
            ctx.stroke();
            // Arrow head pointing up-left
            ctx.beginPath();
            ctx.moveTo(x + 2, y + 2);
            ctx.lineTo(x + 1.5, y + 4);
            ctx.lineTo(x + 3, y + 3);
            ctx.closePath();
            ctx.fill();
        }
    };

    const drawRetroMessageDialog = (ctx: CanvasRenderingContext2D, offsetX: number, offsetY: number, message: string, isConfirmation: boolean = false) => {
        const dialogW = 120, dialogH = 40;
        const dialogX = offsetX + Math.floor((EXP_WIDTH - dialogW) / 2);
        const dialogY = offsetY + Math.floor((EXP_HEIGHT - dialogH) / 2);

        drawRetroRect(ctx, dialogX, dialogY, dialogW, dialogH, LIGHT_GRAY);
        drawRetroRect(ctx, dialogX, dialogY, dialogW, 1, WHITE);
        drawRetroRect(ctx, dialogX, dialogY, 1, dialogH, WHITE);
        drawRetroRect(ctx, dialogX, dialogY + dialogH - 1, dialogW, 1, BLACK);
        drawRetroRect(ctx, dialogX + dialogW - 1, dialogY, 1, dialogH, BLACK);
        drawRetroRect(ctx, dialogX + 1, dialogY + dialogH - 2, dialogW - 2, 1, DARK_GRAY);
        drawRetroRect(ctx, dialogX + dialogW - 2, dialogY + 1, 1, dialogH - 2, DARK_GRAY);

        const msgWidth = message.length * 6;
        const msgX = dialogX + Math.floor((dialogW - msgWidth) / 2);
        drawRetroText(ctx, message, msgX, dialogY + 8, BLACK);

        if (isConfirmation) {
            const btnW = 30;
            const gap = 10;
            const totalBtnW = btnW * 2 + gap;
            const startX = dialogX + Math.floor((dialogW - totalBtnW) / 2);

            drawRetroButton(ctx, startX, dialogY + 22, btnW, BUTTON_HEIGHT, "YES");
            drawRetroButton(ctx, startX + btnW + gap, dialogY + 22, btnW, BUTTON_HEIGHT, "NO");
        } else {
            const btnX = dialogX + Math.floor((dialogW - 30) / 2);
            drawRetroButton(ctx, btnX, dialogY + 22, 30, BUTTON_HEIGHT, "OK");
        }
    };
    const drawRetroCursor = (ctx: CanvasRenderingContext2D, x: number, y: number) => {
        const cursor = [
            [1, 0, 0, 0, 0, 0, 0, 0], [1, 1, 0, 0, 0, 0, 0, 0], [1, 2, 1, 0, 0, 0, 0, 0],
            [1, 2, 2, 1, 0, 0, 0, 0], [1, 2, 2, 2, 1, 0, 0, 0], [1, 2, 2, 2, 2, 1, 0, 0],
            [1, 2, 2, 2, 2, 2, 1, 0], [1, 2, 2, 2, 1, 1, 1, 1], [1, 2, 1, 2, 1, 0, 0, 0],
            [1, 1, 0, 1, 2, 1, 0, 0], [1, 0, 0, 1, 2, 1, 0, 0], [0, 0, 0, 0, 1, 1, 0, 0],
        ];
        for (let py = 0; py < cursor.length; py++) {
            for (let px = 0; px < cursor[py].length; px++) {
                const val = cursor[py][px];
                if (val === 1) setRetroPixel(ctx, x + px, y + py, BLACK);
                else if (val === 2) setRetroPixel(ctx, x + px, y + py, WHITE);
            }
        }
    };

    const renderFileExplorer = useCallback((ctx: CanvasRenderingContext2D) => {
        const { isCreatingFolder, isCreatingFile, newFolderName, newFileName, cursorVisible, selectedIndex, scrollOffset, message, confirmAction, passwordPrompt, passwordInput } = explorerState;
        const x = EXP_OFFSET_X;
        const y = EXP_OFFSET_Y;

        // Background and border
        drawRetroRect(ctx, x, y, EXP_WIDTH, EXP_HEIGHT, DARK_GRAY);
        drawRetroRect(ctx, x + 1, y + 1, EXP_WIDTH - 2, EXP_HEIGHT - 2, LIGHT_GRAY);
        drawRetroRect(ctx, x + 1, y + 1, EXP_WIDTH - 2, TITLE_BAR_HEIGHT, DARK_GRAY);
        drawRetroText(ctx, "FILES", x + 4, y + 3, WHITE);

        // Close button shifted down 1px and right 1px
        drawRetroCloseButton(ctx, x + EXP_WIDTH - 10, y + 2);

        const contentY = y + TITLE_BAR_HEIGHT + 1;
        const contentHeight = EXP_HEIGHT - TITLE_BAR_HEIGHT - BUTTON_HEIGHT - 3;
        const items = explorerItems;
        const visibleItems = Math.floor(contentHeight / ITEM_HEIGHT);
        const needsScrollbar = items.length > visibleItems;
        const contentWidth = needsScrollbar ? EXP_WIDTH - 4 - SCROLL_BAR_WIDTH : EXP_WIDTH - 4;
        const ITEM_START_Y = contentY + 2;

        drawRetroRect(ctx, x + 2, contentY, contentWidth, contentHeight, WHITE);

        // Draw Items
        for (let i = 0; i < visibleItems && i + scrollOffset < items.length; i++) {
            const item = items[i + scrollOffset];
            const itemY = ITEM_START_Y + i * ITEM_HEIGHT;
            const actualIndex = i + scrollOffset;

            if (selectedIndex === actualIndex) {
                // Selection Box
                drawRetroRect(ctx, x + 3, itemY, contentWidth - 2, 1, DARK_GRAY); // Top
                drawRetroRect(ctx, x + 3, itemY + ITEM_HEIGHT - 1, contentWidth - 2, 1, DARK_GRAY); // Bottom
                drawRetroRect(ctx, x + 3, itemY, 1, ITEM_HEIGHT, DARK_GRAY); // Left
                drawRetroRect(ctx, x + 3 + contentWidth - 2 - 1, itemY, 1, ITEM_HEIGHT, DARK_GRAY); // Right
            }

            if (item.type === 'folder') drawRetroFolderIcon(ctx, x + 4, itemY + 2);
            else if (item.type === 'world') drawRetroWorldIcon(ctx, x + 4, itemY + 2);
            else drawRetroFileIcon(ctx, x + 4, itemY + 2);

            // Add [P] suffix for protected folders
            const displayName = (item.type === 'folder' && item.isProtected) ? `${item.name} [P]` : item.name || "";
            drawRetroText(ctx, displayName, x + TEXT_START_X, itemY + 3, BLACK, contentWidth - TEXT_START_X - 4);
        }

        // Draw input fields (New Folder / New File)
        if (isCreatingFolder || isCreatingFile) {
            const inputIndex = Math.min(items.length - scrollOffset, visibleItems);
            const inputY = ITEM_START_Y + inputIndex * ITEM_HEIGHT;

            if (inputY < ITEM_START_Y + visibleItems * ITEM_HEIGHT) {
                if (isCreatingFolder) drawRetroFolderIcon(ctx, x + 4, inputY + 2);
                else drawRetroFileIcon(ctx, x + 4, inputY + 2);

                drawRetroRect(ctx, x + TEXT_START_X - 1, inputY + 1, EXP_WIDTH - TEXT_START_X - SCROLL_BAR_WIDTH - 6, 9, WHITE);
                drawRetroRect(ctx, x + TEXT_START_X - 1, inputY + 1, EXP_WIDTH - TEXT_START_X - SCROLL_BAR_WIDTH - 6, 1, DARK_GRAY); // Top Border
                drawRetroRect(ctx, x + TEXT_START_X - 1, inputY + 1, 1, 9, DARK_GRAY); // Left Border

                const text = isCreatingFolder ? newFolderName : newFileName;
                drawRetroText(ctx, text, x + TEXT_START_X, inputY + 3, BLACK);
                if (cursorVisible) {
                    const cursorX = x + TEXT_START_X + text.length * 6;
                    drawRetroRect(ctx, cursorX, inputY + 2, 1, 6, BLACK);
                }
            }
        }

        // Scrollbar
        if (needsScrollbar) {
            const scrollBarX = x + EXP_WIDTH - 2 - SCROLL_BAR_WIDTH;
            const scrollBarY = contentY;
            drawRetroRect(ctx, scrollBarX, scrollBarY, SCROLL_BAR_WIDTH, contentHeight, LIGHT_GRAY);
            drawRetroRect(ctx, scrollBarX, scrollBarY, 1, contentHeight, DARK_GRAY); // Left Border of scroll area

            const thumbHeight = Math.max(6, Math.floor((contentHeight * visibleItems) / items.length));
            const maxScrollOffset = items.length - visibleItems;
            const thumbY = scrollBarY + Math.floor(((contentHeight - thumbHeight) * scrollOffset) / maxScrollOffset);

            drawRetroRect(ctx, scrollBarX + 1, thumbY, SCROLL_BAR_WIDTH - 2, thumbHeight, LIGHT_GRAY);
            drawRetroRect(ctx, scrollBarX + 1, thumbY, SCROLL_BAR_WIDTH - 2, 1, WHITE); // Top highlight
            drawRetroRect(ctx, scrollBarX + 1, thumbY, 1, thumbHeight, WHITE); // Left highlight
            drawRetroRect(ctx, scrollBarX + 1, thumbY + thumbHeight - 1, SCROLL_BAR_WIDTH - 2, 1, DARK_GRAY); // Bottom shadow
            drawRetroRect(ctx, scrollBarX + SCROLL_BAR_WIDTH - 2, thumbY, 1, thumbHeight, DARK_GRAY); // Right shadow
        }

        // Dynamic Buttons
        const buttonY = y + EXP_HEIGHT - BUTTON_HEIGHT - 1;

        const btn1Text = "NEW FOLDER";
        let btn2Text = "NEW SAVE";

        if (fileExplorerMode === 'LOAD_SPRITES' || fileExplorerMode === 'LOAD_WORLD') {
            btn2Text = "LOAD";
        } else if (fileExplorerMode === 'SAVE_SPRITES' || fileExplorerMode === 'SAVE_WORLD') {
            // SAVE MODE Logic
            if (isCreatingFile) {
                btn2Text = "SAVE";
            } else if (selectedIndex !== null) {
                const selectedItem = items[selectedIndex];
                if ((selectedItem && selectedItem.type === 'file') || (selectedItem && selectedItem.type === 'world')) {
                    btn2Text = "SAVE OVER";
                }
            }
        }

        // Dynamic Button Slots
        const b1W = 68; // Reduced by 2px
        const b2W = 58; // Increased by 4px
        const b3W = 24;

        const b1X = x + 2;
        const b2X = b1X + b1W + 2;
        const b3X = b2X + b2W + 2;

        drawRetroButton(ctx, b1X, buttonY, b1W, BUTTON_HEIGHT, btn1Text, isButtonPressed("FOLDER"));
        const btn2PressName = (fileExplorerMode === 'LOAD_SPRITES' || fileExplorerMode === 'LOAD_WORLD') ? 'LOAD' : 'SAVE';
        const isLoadDisabled = (fileExplorerMode === 'LOAD_SPRITES' || fileExplorerMode === 'LOAD_WORLD') &&
            (selectedIndex === null || !items[selectedIndex] || (items[selectedIndex].type !== 'file' && items[selectedIndex].type !== 'world'));
        drawRetroButton(ctx, b2X, buttonY, b2W, BUTTON_HEIGHT, btn2Text, isButtonPressed(btn2PressName), isLoadDisabled);

        if (selectedIndex !== null) {
            const item = items[selectedIndex];
            if (item && item.name !== "..") {
                drawRetroButton(ctx, b3X, buttonY, b3W, BUTTON_HEIGHT, "DEL", isButtonPressed("DEL"));
            }
        }

        // Main Border
        drawRetroRect(ctx, x, y, EXP_WIDTH, 1, BLACK);
        drawRetroRect(ctx, x, y + EXP_HEIGHT - 1, EXP_WIDTH, 1, BLACK);
        drawRetroRect(ctx, x, y, 1, EXP_HEIGHT, BLACK);
        drawRetroRect(ctx, x + EXP_WIDTH - 1, y, 1, EXP_HEIGHT, BLACK);

        if (passwordPrompt) {
            // Password input dialog
            const dialogW = 120;
            const dialogH = 40;
            const dialogX = x + (EXP_WIDTH - dialogW) / 2;
            const dialogY = y + (EXP_HEIGHT - dialogH) / 2;

            // Dialog background (light grey like buttons)
            drawRetroRect(ctx, dialogX, dialogY, dialogW, dialogH, LIGHT_GRAY);
            drawRetroRect(ctx, dialogX + 1, dialogY + 1, dialogW - 2, dialogH - 2, LIGHT_GRAY);

            // Title
            drawRetroText(ctx, "PASSWORD:", dialogX + 4, dialogY + 4, BLACK);

            // Input field (white background)
            const inputY = dialogY + 14;
            const inputW = dialogW - 8;
            drawRetroRect(ctx, dialogX + 4, inputY, inputW, 10, WHITE);
            drawRetroRect(ctx, dialogX + 4, inputY, inputW, 1, DARK_GRAY); // Top border
            drawRetroRect(ctx, dialogX + 4, inputY, 1, 10, DARK_GRAY); // Left border

            // Show masked password (asterisks)
            const maskedText = "*".repeat(passwordInput.length);
            drawRetroText(ctx, maskedText, dialogX + 6, inputY + 2, BLACK);

            // Cursor
            if (cursorVisible) {
                const cursorX = dialogX + 6 + maskedText.length * 6;
                drawRetroRect(ctx, cursorX, inputY + 1, 1, 7, BLACK);
            }

            // OK and CANCEL buttons (CANCEL is 10px wider)
            const okBtnW = 30;
            const cancelBtnW = 40;
            const gap = 10;
            const totalBtnW = okBtnW + cancelBtnW + gap;
            const startX = dialogX + Math.floor((dialogW - totalBtnW) / 2);
            drawRetroButton(ctx, startX, dialogY + 26, okBtnW, BUTTON_HEIGHT, "OK");
            drawRetroButton(ctx, startX + okBtnW + gap, dialogY + 26, cancelBtnW, BUTTON_HEIGHT, "CANCEL");

            // Dialog border
            drawRetroRect(ctx, dialogX, dialogY, dialogW, 1, BLACK);
            drawRetroRect(ctx, dialogX, dialogY + dialogH - 1, dialogW, 1, BLACK);
            drawRetroRect(ctx, dialogX, dialogY, 1, dialogH, BLACK);
            drawRetroRect(ctx, dialogX + dialogW - 1, dialogY, 1, dialogH, BLACK);
        } else if (confirmAction) {
            const msg = confirmAction === 'DELETE' ? "DELETE FILE?" : "OVERWRITE?";
            drawRetroMessageDialog(ctx, x, y, msg, true);
        } else if (message) {
            drawRetroMessageDialog(ctx, x, y, message, false);
        }

        if (mousePos) {
            drawRetroCursor(ctx, mousePos.x, mousePos.y);
        }
    }, [explorerState, explorerItems, mousePos, fileExplorerMode]);

    const renderGame = useCallback(() => {
        const canvas = canvasRef.current; if (!canvas) return;
        const ctx = canvas.getContext('2d'); if (!ctx) return;

        const currentDisplayLevel = levelDuringAction ?? (mode === 'PLAY' ? localLevelData : level.levelData);
        const player = playerRef.current;

        ctx.fillStyle = palette[1] || '#000000';
        ctx.fillRect(0, 0, GAME_WIDTH, GAME_HEIGHT);

        currentDisplayLevel.forEach(pAsset => {
            if (mode === 'EDIT' && dragState && dragState.asset.id === pAsset.id) return;
            if (mode === 'PLAY' && (assets[pAsset.assetId]?.type === 'SLIME' || assets[pAsset.assetId]?.type === 'PUDDLE' || assets[pAsset.assetId]?.type === 'BAD_MAN')) return;

            // Check for remaining gems (for Level Ladder visibility)
            const hasRemainingGems = currentDisplayLevel.some(p => assets[p.assetId]?.type === 'GEM' && !collectedItemsRef.current.has(p.id));
            if (mode === 'PLAY' && assets[pAsset.assetId]?.type === 'LEVEL_LADDER' && hasRemainingGems) return;

            // Skip rendering collected items immediately (before React state updates)
            if (mode === 'PLAY' && collectedItemsRef.current.has(pAsset.id)) return;
            const asset = assets[pAsset.assetId];
            if (asset) {
                // Use rotation for puddles if available
                const rotation = pAsset.rotation !== undefined ? pAsset.rotation : undefined;
                drawSprite(ctx, asset.data, pAsset.x, pAsset.y, rotation !== undefined ? { rotate: rotation } : undefined);
            }
        });

        // DEBUG: Visualize collision fields in bright red
        const DEBUG_COLLISION = true; // Set to false to disable
        if (DEBUG_COLLISION && mode === 'PLAY') {
            ctx.fillStyle = '#FF0000'; // Bright red
            ctx.globalAlpha = 0.5; // Semi-transparent

            // Get current platform colliders from the game logic
            const nearbyAssets = currentDisplayLevel;
            const solidPlatforms = nearbyAssets.filter(p => {
                const type = assets[p.assetId]?.type;
                return type === 'PLATFORM' || (type === 'DOOR' && !player.hasKey);
            });

            const platformPositions = new Set(solidPlatforms.map(p => `${p.x},${p.y}`));
            const hasNeighborPlatform = (x: number, y: number): boolean => {
                return platformPositions.has(`${x},${y}`);
            };

            const generateCollisionMask = (platformX: number, platformY: number): boolean[][] => {
                const mask: boolean[][] = Array.from({ length: TILE_SIZE }, () =>
                    Array.from({ length: TILE_SIZE }, () => true)
                );

                const hasLeft = hasNeighborPlatform(platformX - TILE_SIZE, platformY);
                const hasRight = hasNeighborPlatform(platformX + TILE_SIZE, platformY);
                const hasTop = hasNeighborPlatform(platformX, platformY - TILE_SIZE);
                const hasBottom = hasNeighborPlatform(platformX, platformY + TILE_SIZE);

                // Round corners
                if (!hasTop && !hasLeft) {
                    mask[0][0] = false; mask[0][1] = false; mask[1][0] = false;
                }
                if (!hasTop && !hasRight) {
                    mask[0][7] = false; mask[0][6] = false; mask[1][7] = false;
                }
                if (!hasBottom && !hasLeft) {
                    mask[7][0] = false; mask[7][1] = false; mask[6][0] = false;
                }
                if (!hasBottom && !hasRight) {
                    mask[7][7] = false; mask[7][6] = false; mask[6][7] = false;
                }

                // Remove 1 pixel from exposed vertical sides (for smooth gap sliding)
                if (!hasLeft) {
                    for (let y = 0; y < TILE_SIZE; y++) {
                        mask[y][0] = false;
                    }
                }
                if (!hasRight) {
                    for (let y = 0; y < TILE_SIZE; y++) {
                        mask[y][7] = false;
                    }
                }

                return mask;
            };

            /*
            // DEBUG: Draw collision masks
            ctx.fillStyle = 'rgba(255, 0, 0, 0.5)';
            solidPlatforms.forEach(p => {
                const mask = generateCollisionMask(p.x, p.y);
                for (let y = 0; y < TILE_SIZE; y++) {
                    for (let x = 0; x < TILE_SIZE; x++) {
                        if (mask[y][x]) {
                            ctx.fillRect(p.x + x, p.y + y, 1, 1);
                        }
                    }
                }
            });
            ctx.globalAlpha = 1.0; // Reset alpha
            */
        }

        if (mode === 'PLAY') {
            enemyStatesRef.current.forEach(enemy => {
                const asset = assets[enemy.assetId];
                if (asset) {
                    const frameData = getSpriteForState(asset, enemy.animationState, enemy.animationFrame);
                    drawSprite(ctx, frameData, enemy.x, enemy.y);
                }
            });

            puddleStatesRef.current.forEach(puddle => {
                const asset = assets[puddle.assetId];
                if (asset) {
                    const rotation = puddle.rotation || 0;
                    const animState = puddle.animationState || 'WALKING';
                    const frameData = getSpriteForState(asset, animState, puddle.animationFrame);
                    const facing = puddle.facingDirection === -1;

                    // Main Sprite
                    drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: rotation, flipH: facing });
                    /*
                    const animState = puddle.animationState || 'WALKING';
                    const frameData = getSpriteForState(asset, animState, puddle.animationFrame);
                    const facing = puddle.facingDirection === -1;
        
                    // Grid boundaries of the Attached Block
                    const gx = puddle.gridX;
                    const gy = puddle.gridY;
                    const tileLeft = gx * TILE_SIZE;
                    const tileRight = (gx + 1) * TILE_SIZE;
                    const tileTop = gy * TILE_SIZE;
                    const tileBottom = (gy + 1) * TILE_SIZE;
        
                    let drawnTail = false;
        
                    // Checks for "Underhang" (Coming from a previous side)
        
                    // --- SIDE: TOP ---
                    if (puddle.side === 'TOP') {
                        // Coming from LEFT (x < tileLeft)
                        if (puddle.x < tileLeft) {
                            const d = tileLeft - puddle.x; // Amount still on Left face
                            // Draw Main (Top Side, Clipped Left)
                            ctx.save();
                            ctx.beginPath(); ctx.rect(tileLeft, puddle.y, TILE_SIZE, TILE_SIZE); ctx.clip();
                            drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 0, flipH: facing });
                            ctx.restore();
        
                            // Draw Tail (Left Side, Rot 270)
                            // Tail is on Left Face. Moving Up.
                            // Tail Y range: [tileTop, tileTop + d]
                            ctx.save();
                            ctx.beginPath(); ctx.rect(tileLeft - TILE_SIZE, tileTop, TILE_SIZE, d); ctx.clip();
                            // Position logic: Head at 'tileLeft'. Tail length d.
                            // Sprite (Rot 270) 'y' corresponds to 'x' on Top.
                            // We want sprite bottom (right in source) to align with tileTop.
                            // drawSprite at (tileLeft - TILE, tileTop + d - TILE)
                            drawSprite(ctx, frameData, tileLeft - TILE_SIZE, tileTop - (TILE_SIZE - d), { rotate: 270, flipH: facing });
                            ctx.restore();
                            drawnTail = true;
                        }
                        // Coming from RIGHT (x + 16 > tileRight ? No, coming from Right means x starts > tileRight? No. 
                        // If coming from Right (CCW), x decreases. Starts at tileRight. x > tileRight.
                        else if (puddle.x > tileLeft) { // Wait, standard range is [tileLeft, tileRight-16].
                            // If x > tileRight - 16, it might be leaving to Right?
                            // But here we check UNDERHANG (Entry).
                            // Entry from Right means x > tileRight - 16?
                            // My puddleUtils sets x -= 16 (Backwards).
                            // If coming from Right (CCW), target is Top. Dir = Left (-1). x += 16.
                            // So x starts at tileRight (or tileRight-16 + 16 = tileRight).
                            // Then moves left.
                            // So x > tileRight - 16 (actually x > something).
                            // Let's assume standard tile width 16.
                            // If x > tileRight - TILE_SIZE: Normal if fully on tile?
                            // No. If x starts at tileRight.
                            if (puddle.x > tileRight - TILE_SIZE + 0.1) {
                                // Potentially coming from Right?
                                // Only if we assume Puddle width is TILE_SIZE.
                                const overhang = puddle.x - (tileRight - TILE_SIZE);
                                if (overhang > 0.1) {
                                    // This could optionally be "Leaving to Right".
                                    // But based on puddleUtils offset logic:
                                    // If we came from Right, x was set to tileRight.
                                    // So x IS > tileRight - 16.
        
                                    // Note: This overlaps with "Leaving" logic.
                                    // But since we strictly switched side in puddleUtils, we are conceptually Entering.
                                    // Draw Tail on Right Side.
        
                                    // Clip Main
                                    ctx.save();
                                    ctx.beginPath(); ctx.rect(tileLeft, puddle.y, tileRight - tileLeft, TILE_SIZE); ctx.clip();
                                    drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 0, flipH: facing });
                                    ctx.restore();
        
                                    // Draw Tail (Right Side, Rot 90)
                                    // Tail Y range: [tileTop, tileTop + overhang].
                                    ctx.save();
                                    ctx.beginPath(); ctx.rect(tileRight, tileTop, TILE_SIZE, overhang); ctx.clip();
                                    drawSprite(ctx, frameData, tileRight, tileTop - (TILE_SIZE - overhang), { rotate: 90, flipH: facing });
                                    ctx.restore();
                                    drawnTail = true;
                                }
                            }
                        }
                    }
        
                    // --- SIDE: RIGHT ---
                    else if (puddle.side === 'RIGHT') {
                        // Coming from TOP (y < tileTop)
                        if (puddle.y < tileTop) {
                            const d = tileTop - puddle.y;
                            // Clip Main
                            ctx.save();
                            ctx.beginPath(); ctx.rect(puddle.x, tileTop, TILE_SIZE, TILE_SIZE); ctx.clip();
                            drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 90, flipH: facing });
                            ctx.restore();
        
                            // Draw Tail (Top Side, Rot 0)
                            // Tail X range: [tileRight - d, tileRight]
                            ctx.save();
                            ctx.beginPath(); ctx.rect(tileRight - d, tileTop - TILE_SIZE, d, TILE_SIZE); ctx.clip();
                            drawSprite(ctx, frameData, tileRight - TILE_SIZE + (TILE_SIZE - d), tileTop - TILE_SIZE, { rotate: 0, flipH: facing });
                            ctx.restore();
                            drawnTail = true;
                        }
                        // Coming from BOTTOM (y > tileBottom - 16?)
                        // If coming from Bottom (moving Up), y += 16. y starts at tileBottom.
                        else if (puddle.y > tileTop) {
                            if (puddle.y > tileBottom - TILE_SIZE + 0.1) {
                                const overhang = puddle.y - (tileBottom - TILE_SIZE);
                                // Tail on Bottom Side (Rot 180)
                                ctx.save();
                                ctx.beginPath(); ctx.rect(puddle.x, tileTop, TILE_SIZE, tileBottom - tileTop); ctx.clip();
                                drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 90, flipH: facing });
                                ctx.restore();
        
                                ctx.save();
                                ctx.beginPath(); ctx.rect(tileRight - overhang, tileBottom, overhang, TILE_SIZE); ctx.clip();
                                // Rot 180.
                                drawSprite(ctx, frameData, tileRight - TILE_SIZE + (TILE_SIZE - overhang), tileBottom, { rotate: 180, flipH: facing });
                                ctx.restore();
                                drawnTail = true;
                            }
                        }
                    }
        
                    // --- SIDE: BOTTOM ---
                    else if (puddle.side === 'BOTTOM') {
                        // Coming from RIGHT (x > tileRight - 16?)
                        // If moving Left, x starts at tileRight.
                        if (puddle.x > tileLeft) {
                            if (puddle.x > tileRight - TILE_SIZE + 0.1) {
                                const overhang = puddle.x - (tileRight - TILE_SIZE);
                                // Tail on Right Side (Rot 90)
                                ctx.save();
                                ctx.beginPath(); ctx.rect(tileLeft, puddle.y, tileRight - tileLeft, TILE_SIZE); ctx.clip();
                                drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 180, flipH: facing });
                                ctx.restore();
        
                                ctx.save();
                                ctx.beginPath(); ctx.rect(tileRight, tileBottom - overhang, TILE_SIZE, overhang); ctx.clip();
                                // Rot 90
                                drawSprite(ctx, frameData, tileRight, tileBottom - TILE_SIZE + (TILE_SIZE - overhang), { rotate: 90, flipH: facing });
                                ctx.restore();
                                drawnTail = true;
                            }
                        }
                        // Coming from LEFT (x < tileLeft)
                        else if (puddle.x < tileLeft) {
                            const d = tileLeft - puddle.x;
                            ctx.save();
                            ctx.beginPath(); ctx.rect(tileLeft, puddle.y, TILE_SIZE, TILE_SIZE); ctx.clip();
                            drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 180, flipH: facing });
                            ctx.restore();
        
                            // Tail on Left Side (Rot 270)
                            ctx.save();
                            ctx.beginPath(); ctx.rect(tileLeft - TILE_SIZE, tileBottom - d, TILE_SIZE, d); ctx.clip();
                            drawSprite(ctx, frameData, tileLeft - TILE_SIZE, tileBottom - TILE_SIZE + (TILE_SIZE - d), { rotate: 270, flipH: facing });
                            ctx.restore();
                            drawnTail = true;
                        }
                    }
        
                    // --- SIDE: LEFT ---
                    else if (puddle.side === 'LEFT') {
                        // Coming from BOTTOM (y > tileBottom - 16?)
                        // If moving Up, y starts at tileBottom.
                        if (puddle.y > tileTop) {
                            if (puddle.y > tileBottom - TILE_SIZE + 0.1) {
                                const overhang = puddle.y - (tileBottom - TILE_SIZE);
                                // Tail on Bottom Side (Rot 180)
                                ctx.save();
                                ctx.beginPath(); ctx.rect(puddle.x, tileTop, TILE_SIZE, tileBottom - tileTop); ctx.clip();
                                drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 270, flipH: facing });
                                ctx.restore();
        
                                ctx.save(); // Clip on Bottom Face
                                ctx.beginPath(); ctx.rect(tileLeft, tileBottom, overhang, TILE_SIZE); ctx.clip();
                                // Rot 180
                                drawSprite(ctx, frameData, tileLeft - (TILE_SIZE - overhang), tileBottom, { rotate: 180, flipH: facing });
                                ctx.restore();
                                drawnTail = true;
                            }
                        }
                        // Coming from TOP (y < tileTop)
                        else if (puddle.y < tileTop) {
                            const d = tileTop - puddle.y;
                            ctx.save();
                            ctx.beginPath(); ctx.rect(puddle.x, tileTop, TILE_SIZE, TILE_SIZE); ctx.clip();
                            drawSprite(ctx, frameData, puddle.x, puddle.y, { rotate: 270, flipH: facing });
                            ctx.restore();
        
                            // Tail on Top Side (Rot 0)
                            ctx.save();
                            ctx.beginPath(); ctx.rect(tileLeft, tileTop - TILE_SIZE, d, TILE_SIZE); ctx.clip();
                            drawSprite(ctx, frameData, tileLeft - (TILE_SIZE - d), tileTop - TILE_SIZE, { rotate: 0, flipH: facing });
                            ctx.restore();
                            drawnTail = true;
                        }
                    }
        
                    */

                    // DEBUG: Visual Grid Box
                    // Draw a BLUE box around the grid tile the puddle thinks it is attached to
                    const DEBUG_PUDDLE = false;
                    if (DEBUG_PUDDLE) {
                        const bgx = puddle.gridX * TILE_SIZE;
                        const bgy = puddle.gridY * TILE_SIZE;
                        ctx.save();
                        ctx.strokeStyle = '#00FFFF'; // Cyan/Blue
                        ctx.lineWidth = 1;
                        ctx.strokeRect(bgx + 0.5, bgy + 0.5, TILE_SIZE - 1, TILE_SIZE - 1);
                        ctx.restore();
                    }
                }
            });

            badManStatesRef.current.forEach(badMan => {
                const asset = assets[badMan.assetId];
                if (asset) {
                    if (badMan.isVisible === false) return; // Respect visibility (blinking/dead)

                    // Stunned/Waking Rendering with Offset
                    const frameData = getSpriteForState(asset, badMan.animationState, badMan.animationFrame);
                    drawSprite(ctx, frameData, badMan.x, badMan.y, { flipH: badMan.facingDirection === -1 });
                }
            });

            let shouldDrawPlayer = !(player.isInvincible && Math.floor(Date.now() / 250) % 2 !== 0);
            if (shouldDrawPlayer && !player.isDead && !player.hasWon) {
                const spriteToDraw = getSpriteForState(playerAsset, player.animationState, player.animationFrame);
                drawSprite(ctx, spriteToDraw, player.x, player.y, { flipH: player.facingDirection === -1 });
            } else if (player.isDead) {
                // Draw dying sprite if dead
                const spriteToDraw = getSpriteForState(playerAsset, 'DYING', player.animationFrame);
                drawSprite(ctx, spriteToDraw, player.x, player.y, { flipH: player.facingDirection === -1 });
            }

            if (player.isSpikeImmune && Math.floor(Date.now() / 150) % 2 === 0) {
                const effectColor = palette[themeInfo.textColorIndex ?? 4] || '#FFFFFF';
                ctx.globalAlpha = 0.4; ctx.fillStyle = effectColor;
                ctx.fillRect(player.x, player.y, player.width, player.height);
                ctx.globalAlpha = 1.0;
            }
            if (player.hasKey && Math.floor(Date.now() / 300) % 2 === 0) {
                drawSprite(ctx, assets.key.data, GAME_WIDTH - TILE_SIZE - 4, 4);
            }
        } else if (mode === 'EDIT') {
            if (!dragState?.isPlayer) {
                // Use getPreviewSprite for the player start position marker
                const sprite = getPreviewSprite(playerAsset);
                drawSprite(ctx, sprite, level.playerStartPos.x, level.playerStartPos.y, { opacity: 0.75 });
            }

            // Check if mouse is hovering over a movable asset
            let hoveringOverMovableAsset = false;
            // ... (hover logic remains same) ...

            // Draw ghost preview only if not hovering over a movable asset
            if (mousePos && !dragState && editorActionState.current === 'none' && !fileExplorerMode && !hoveringOverMovableAsset) {
                const selectedAsset = assets[selectedAssetId];
                if (selectedAsset) {
                    const gridX = Math.floor(mousePos.x / TILE_SIZE) * TILE_SIZE;
                    const gridY = Math.floor(mousePos.y / TILE_SIZE) * TILE_SIZE;
                    const isPuddle = selectedAsset.type === 'PUDDLE';

                    // Use getPreviewSprite for the ghost preview
                    const sprite = getPreviewSprite(selectedAsset);

                    drawSprite(ctx, sprite, gridX, gridY, {
                        opacity: 0.5,
                        rotate: isPuddle ? puddleRotation : undefined
                    });
                }
            }

            // Draw Level
            currentDisplayLevel.forEach(p => {
                const asset = assets[p.assetId];
                if (asset) {
                    const isPuddle = asset.type === 'PUDDLE';
                    const rotation = isPuddle && p.rotation !== undefined ? p.rotation : undefined;
                    // Use getPreviewSprite to show correct animation frame
                    const sprite = getPreviewSprite(asset);
                    drawSprite(ctx, sprite, p.x, p.y, {
                        opacity: isPuddle ? 0.8 : 1, // Slight transparency for puddles in edit mode? OR keep standard. Puddles transparency was not standard.
                        // Actually, in the original code, puddles didn't have special opacity here.
                        rotate: rotation,
                        flipH: false // Default flip
                    });
                }
            });

            // Draw moving asset with rotation applied for puddles
            if (dragState && mousePos) {
                const asset = dragState.isPlayer ? playerAsset : assets[dragState.asset.assetId];
                const gridX = Math.floor(mousePos.x / TILE_SIZE) * TILE_SIZE;
                const gridY = Math.floor(mousePos.y / TILE_SIZE) * TILE_SIZE;
                const isPuddle = !dragState.isPlayer && assets[dragState.asset.assetId]?.type === 'PUDDLE';
                const rotation = isPuddle ? dragState.asset.rotation : undefined;

                // Use getPreviewSprite for the dragged asset
                const sprite = getPreviewSprite(asset);

                drawSprite(ctx, sprite, gridX, gridY, { opacity: 0.7, rotate: rotation });
            }

            // ... (existing code for selection box and teleporter IDs) ... 

            // RENDER PLACED ASSETS FOR EDIT MODE
            // Since we are not running the game loop, we need to manually draw the assets
            // Note: The background/overlay grids are handled by the separate layers, 
            // but for "Sprites" (Slimes, Puddles, etc) that might need dynamic preview, we should ensure they look right.
            // Wait - the current implementation draws everything from `currentDisplayLevel`.
            // Let's verify where `currentDisplayLevel` is drawn. 
            // It seems I missed the main draw loop for EDIT mode in this replacement block.
            // The main draw loop is actually SHARED between modes at the top of the function (lines 1136+).
            // I need to update THAT loop as well.

            // Fix: Redoing the replacement to target the correct areas. 
            // The previous replacement only targeted the EDIT specific block at the end of the effect.
            // I need to update the main render loop (lines 1136+) and the EDIT block (lines 1361+).
            ctx.strokeStyle = '#f4f4f4'; ctx.lineWidth = 1;
            ctx.strokeRect(editSquarePos.x - 0.5, editSquarePos.y - 0.5, TILE_SIZE + 1, TILE_SIZE + 1);

            const teleporters = currentDisplayLevel.filter(p => assets[p.assetId]?.type === 'TELEPORTER');
            const seenPairIds = new Set<number>();
            teleporters.forEach(t => {
                if (t.teleporterPairId !== undefined && !seenPairIds.has(t.teleporterPairId)) {
                    const pair = teleporters.filter(other => other.teleporterPairId === t.teleporterPairId);
                    if (pair.length === 2) {
                        const pairIdStr = String(t.teleporterPairId);
                        const textColor = palette[themeInfo.textColorIndex ?? 4] ?? '#FFFFFF';
                        pair.forEach(member => {
                            const textWidth = getTextWidth(pairIdStr);
                            const x = member.x + (TILE_SIZE - textWidth) / 2;
                            let y = member.y - 6;
                            if (member.y < 6) {
                                y = member.y + 1;
                                ctx.save(); ctx.fillStyle = palette[1] || '#000000'; ctx.globalAlpha = 0.6;
                                ctx.fillRect(Math.floor(x) - 1, y, textWidth + 2, 6); ctx.restore();
                            }
                            drawText(ctx, pairIdStr, x, y, textColor);
                        });
                    }
                    seenPairIds.add(t.teleporterPairId);
                }
            });
        }

        if (fileExplorerMode) {
            renderFileExplorer(ctx);
        }

    }, [assets, playerAsset, drawSprite, palette, level.levelData, level.playerStartPos, mode, mousePos, selectedAssetId, localLevelData, editSquarePos, dragState, levelDuringAction, themeInfo, fileExplorerMode, renderFileExplorer, getPreviewSprite]);

    const resetPlayer = useCallback(() => {
        const player = playerRef.current;
        player.x = level.playerStartPos.x; player.y = level.playerStartPos.y;
        player.vx = 0; player.vy = 0; player.onGround = false; player.isClimbing = false;
        player.currentLadderId = null; player.targetX = null; player.targetY = null;
        player.teleportCooldown = 0; player.jumpCooldown = 0; player.ladderSwitchCooldown = 0;
        player.ladderGrabCooldown = 0; player.ladderSidewaysCooldown = 0; player.collisionDisabledCooldown = 0; player.isSwitchingLadders = false;
        player.isDetaching = false; player.isDismounting = false; player.justDismountedCooldown = 0;
        player.switchVerticalDirection = 0; player.dying = 0; player.isDead = false;
        player.isInvincible = false; player.hasWon = false; player.wasTouchingHazard = false;
        player.hasKey = false; player.isSpikeImmune = false; player.spikeImmuneCooldown = 0; player.lastTeleporterId = null;
        player.animationState = 'IDLE'; player.animationFrame = 0; player.facingDirection = 1;
        player.coyoteTime = 0; player.jumpBuffer = 0;
        player.state = 'IDLE'; player.remainderX = 0; player.remainderY = 0;
        player.ladderExitTimer = 0; player.ladderExitDirection = 0;
        player.fallStartY = player.y; // Initialize fall start to current Y to prevent spawn landing sound
        player.transitionStartX = 0; player.transitionTargetX = null; player.transitionBypassPlatformY = null;
        setGameState('playing');
        if (input) { input.left = false; input.right = false; input.up = false; input.down = false; }
        collectedItemsRef.current.clear(); // Clear collected items tracking
        setLocalLevelData(level.levelData.map(a => ({ ...a })));

        enemyStatesRef.current = level.levelData
            .filter(pAsset => assets[pAsset.assetId]?.type === 'SLIME')
            .map(pAsset => ({
                id: pAsset.id, assetId: pAsset.assetId, x: pAsset.x, y: pAsset.y, direction: 1,
                moveState: 'IDLE', moveProgress: 0, moveOriginX: pAsset.x, targetX: pAsset.x,
                cooldown: PAUSE_DURATION_FRAMES, animationState: 'WALKING', animationFrame: 0,
            }));

        puddleStatesRef.current = level.levelData
            .filter(pAsset => assets[pAsset.assetId]?.type === 'PUDDLE')
            .map(pAsset => {
                // Determine puddle starting side based on rotation
                let side: 'TOP' | 'BOTTOM' | 'LEFT' | 'RIGHT' | 'LADDER' = 'TOP';
                const rotation = pAsset.rotation ?? 0;
                if (rotation === 90) side = 'RIGHT';
                else if (rotation === 180) side = 'BOTTOM';
                else if (rotation === 270) side = 'LEFT';

                let gx = Math.floor(pAsset.x / TILE_SIZE);
                let gy = Math.floor(pAsset.y / TILE_SIZE);

                // Adjust grid coordinates to point to the SOLID block we are attached to
                if (side === 'TOP') gy += 1;
                else if (side === 'BOTTOM') gy -= 1;
                else if (side === 'RIGHT') gx -= 1;
                else if (side === 'LEFT') gx += 1;

                return {
                    id: pAsset.id, assetId: pAsset.assetId, x: pAsset.x, y: pAsset.y,
                    side,
                    state: 'WALKING', // Initialize with valid state
                    falling: false,
                    animationFrame: 0,
                    facingDirection: 1, // Use facingDirection instead of facing
                    rotation,
                    gridX: gx,
                    gridY: gy,
                    path: [],
                    pathIndex: 0,
                    timer: 0,
                    animationState: 'WALKING',

                    // Legacy/Optional initializers to satisfy type if needed
                    turnTimer: 0, dropTimer: 0, landingTimer: 0, stepsToNextPlan: 0
                };
            });

        badManStatesRef.current = level.levelData
            .filter(pAsset => assets[pAsset.assetId]?.type === 'BAD_MAN')
            .map(pAsset => ({
                id: pAsset.id,
                assetId: pAsset.assetId,
                x: pAsset.x,
                y: pAsset.y,
                vx: 0,
                vy: 0,
                state: 'IDLE',
                facingDirection: 1,
                path: null,
                pathIndex: 0,
                timer: 0,
                animationState: 'IDLE',
                animationFrame: 0,
                onGround: false,
                width: 8, // Standard tile size
                height: 8
            }));
        teleporterHistoryRef.current = []; // Reset history on level load
    }, [level.playerStartPos, level.levelData, input, assets]);

    useEffect(() => {
        const handleAnyKeyRestart = (e: KeyboardEvent) => {
            if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) return;
            if (gameState === 'dead' || gameState === 'won') resetPlayer();
        };
        window.addEventListener('keydown', handleAnyKeyRestart);
        return () => window.removeEventListener('keydown', handleAnyKeyRestart);
    }, [gameState, resetPlayer]);

    // Ensure enemies and player state are initialized when level loads
    useEffect(() => {
        resetPlayer();
    }, [resetPlayer]);

    const updatePhysics = useCallback(() => {
        gameLoopFrameCount.current++;
        const player = playerRef.current;

        let isCurrentlyTouchingHazard = false;

        if (player.dying > 0) {
            player.animationState = 'DYING';
            if (gameLoopFrameCount.current % 5 === 0) player.animationFrame++;
            player.dying--;
            if (player.dying === 0) { player.isDead = true; setGameState('dead'); }
            return;
        }
        if (gameState === 'dead' || gameState === 'won') return;
        if (fileExplorerMode) return; // Pause physics if explorer is open

        if (player.teleportCooldown > 0) player.teleportCooldown--;
        if (player.jumpCooldown > 0) player.jumpCooldown--;
        if (player.ladderSwitchCooldown > 0) player.ladderSwitchCooldown--;
        if (player.ladderGrabCooldown > 0) player.ladderGrabCooldown--;
        if (player.ladderSidewaysCooldown > 0) player.ladderSidewaysCooldown--;
        if (player.collisionDisabledCooldown > 0) player.collisionDisabledCooldown--;
        if (player.justDismountedCooldown > 0) player.justDismountedCooldown--;

        // Slime logic (Patrol) - uses forEach to avoid creating new array each frame
        enemyStatesRef.current.forEach(enemy => {
            const enemyAsset = assets[enemy.assetId];
            if (enemy.cooldown > 0) { enemy.cooldown--; enemy.animationState = 'IDLE'; return; }
            enemy.animationState = 'WALKING';
            if (enemyAsset) {
                const enemyFps = enemyAsset.animationFps || 10;
                const enemyFrameSkip = enemyFps > 0 ? Math.round(60 / enemyFps) : 0;
                if (enemyFrameSkip > 0 && gameLoopFrameCount.current % enemyFrameSkip === 0) enemy.animationFrame++;
            }
            switch (enemy.moveState) {
                case 'IDLE': {
                    const checkDir = enemy.direction;
                    const headingEdgeX = enemy.x + (checkDir > 0 ? TILE_SIZE : -1);
                    const groundEdgeX = enemy.x + (checkDir > 0 ? TILE_SIZE : -1);
                    const wallCheckGridX = Math.floor(headingEdgeX / TILE_SIZE);
                    const groundCheckGridX = Math.floor(groundEdgeX / TILE_SIZE);
                    const enemyGridY = Math.floor((enemy.y + TILE_SIZE / 2) / TILE_SIZE);
                    const groundGridY = Math.floor((enemy.y + TILE_SIZE) / TILE_SIZE);

                    const wIdx = getGridIndex(wallCheckGridX, enemyGridY);
                    const gIdx = getGridIndex(groundCheckGridX, groundGridY);

                    const wallAhead = wIdx !== -1 && spatialGrid[wIdx]?.some(p => assets[p.assetId]?.type === 'PLATFORM');
                    const groundAhead = gIdx !== -1 && spatialGrid[gIdx]?.some(p => { const asset = assets[p.assetId]; return asset && (asset.type === 'PLATFORM' || asset.type === 'LADDER'); });
                    if (wallAhead || !groundAhead) { enemy.direction *= -1; enemy.cooldown = PAUSE_DURATION_FRAMES; }
                    else { enemy.moveState = 'ACCELERATING'; enemy.moveOriginX = enemy.x; enemy.targetX = enemy.x + TILE_SIZE * enemy.direction; enemy.moveProgress = 0; }
                    break;
                }
                case 'ACCELERATING': {
                    enemy.moveProgress += 1 / EASE_DURATION_FRAMES;
                    const easedProgress = easeInQuad(Math.min(1, enemy.moveProgress));
                    enemy.x = enemy.moveOriginX + (enemy.targetX - enemy.moveOriginX) * easedProgress;
                    if (enemy.moveProgress >= 1) {
                        enemy.x = enemy.targetX;
                        // Check for edge/wall after first tile of movement
                        const checkDir = enemy.direction;
                        const headingEdgeX = enemy.x + (checkDir > 0 ? TILE_SIZE : -1);
                        const wallCheckGridX = Math.floor(headingEdgeX / TILE_SIZE);
                        const enemyGridY = Math.floor((enemy.y + TILE_SIZE / 2) / TILE_SIZE);
                        const groundGridY = Math.floor((enemy.y + TILE_SIZE) / TILE_SIZE);

                        const wIdx = getGridIndex(wallCheckGridX, enemyGridY);
                        const gIdx = getGridIndex(wallCheckGridX, groundGridY);

                        const wallAhead = wIdx !== -1 && spatialGrid[wIdx]?.some(p => assets[p.assetId]?.type === 'PLATFORM');
                        const groundAhead = gIdx !== -1 && spatialGrid[gIdx]?.some(p => { const asset = assets[p.assetId]; return asset && (asset.type === 'PLATFORM' || asset.type === 'LADDER'); });
                        // If we hit an edge after first tile, turn around instead of continuing
                        if (wallAhead || !groundAhead) {
                            enemy.direction *= -1;
                            enemy.moveState = 'IDLE';
                            enemy.cooldown = PAUSE_DURATION_FRAMES;
                        } else {
                            enemy.moveState = 'MID_PAUSE';
                            enemy.cooldown = MID_PAUSE_DURATION_FRAMES;
                        }
                    }
                    break;
                }
                case 'MID_PAUSE': { enemy.moveState = 'DECELERATING'; enemy.moveOriginX = enemy.x; enemy.targetX = enemy.x + TILE_SIZE * enemy.direction; enemy.moveProgress = 0; break; }
                case 'DECELERATING': {
                    enemy.moveProgress += 1 / EASE_DURATION_FRAMES;
                    const easedProgress = easeOutQuad(Math.min(1, enemy.moveProgress));
                    enemy.x = enemy.moveOriginX + (enemy.targetX - enemy.moveOriginX) * easedProgress;
                    if (enemy.moveProgress >= 1) {
                        enemy.x = enemy.targetX;
                        enemy.moveState = 'IDLE';
                        enemy.cooldown = PAUSE_DURATION_FRAMES;
                    }
                    break;
                }
            }
        });

        // Puddle Logic (Crawler with Graph AI)
        puddleStatesRef.current.forEach(puddle => {
            const asset = assets[puddle.assetId];
            if (asset && gameLoopFrameCount.current % (Math.round(60 / (asset.animationFps || 5))) === 0) puddle.animationFrame++;

            // Run AI & Physics
            updatePuddle(puddle, { x: player.x, y: player.y, w: player.width, h: player.height }, spatialGrid, assets, puddleStatesRef.current);

            // Map AI state to Animation State
            if (puddle.state === 'WALKING' && puddle.isTurningCorner && puddle.cornerType) {
                if (puddle.cornerType === 'CONVEX') puddle.animationState = 'CORNER_CONVEX';
                else if (puddle.cornerType === 'CONCAVE') puddle.animationState = 'CORNER_CONCAVE';
            } else {
                puddle.animationState = puddle.state; // WALKING, CLIMBING, FALLING, LANDING
            }
        });

        // Bad Man Logic
        const teleporterPairs = new Map<string, PlacedAsset>();
        // Build map: Pair ID -> Partner Asset (Optimization: do this once or use memoized list if simple)
        // Actually, updateBadMan needs Map<teleporterId, PartnerAsset>.
        // memoizedTeleporters has all.
        memoizedTeleporters.forEach(t => {
            if (t.teleporterPairId !== undefined) {
                const partner = memoizedTeleporters.find(other => other.id !== t.id && other.teleporterPairId === t.teleporterPairId);
                if (partner) teleporterPairs.set(t.id, partner);
            }
        });

        badManStatesRef.current.forEach(badMan => {
            const asset = assets[badMan.assetId];
            if (asset) {
                const fps = asset.animationFps || 10;
                if (gameLoopFrameCount.current % (Math.round(60 / fps)) === 0) badMan.animationFrame++;
            }

            updateBadMan(
                badMan,
                { x: player.x, y: player.y },
                teleporterHistoryRef.current,
                spatialGrid,
                assets,
                teleporterPairs
            );
        });

        // Bad Man Collision
        // Bad Man Collision
        badManStatesRef.current.forEach(badMan => {
            const badManAsset = assets[badMan.assetId];
            if (!badManAsset) return;

            const isColliding = checkPixelCollision(
                playerAsset,
                { x: player.x, y: player.y, animationState: player.animationState, animationFrame: player.animationFrame, facingDirection: player.facingDirection },
                badManAsset,
                { x: badMan.x, y: badMan.y, animationState: badMan.animationState, animationFrame: badMan.animationFrame, facingDirection: badMan.facingDirection }
            );

            if (isColliding) {
                // If already stunned, bad man is harmless (pass through)
                if (badMan.stunTimer && badMan.stunTimer > 0) return;

                const playerBottom = player.y + player.height;
                const badManCenterY = badMan.y + badMan.height / 2;

                // Stomp Condition: Falling and feet are above user's midpoint (or top portion)
                if (player.vy > 0 && playerBottom < badManCenterY + 4) {
                    // Stomp!
                    badMan.stunTimer = 60; // 1 second at 60fps
                    player.vy = -3.5; // Bounce
                    playJumpSound();
                } else {
                    // Touch Damage
                    isCurrentlyTouchingHazard = true;
                    if (!player.isSpikeImmune && !player.isInvincible && player.dying <= 0 && !player.isDead) {
                        player.dying = 30; player.vy = -2; playDeathSound();
                    }
                }
            }
        });

        if (player.isDismounting) {
            const targetX = player.targetX as number, targetY = player.targetY as number;
            const speed = LADDER_CLIMB_SPEED, dx = targetX - player.x, dy = targetY - player.y;
            const distance = Math.sqrt(dx * dx + dy * dy);
            if (distance < speed) {
                player.x = targetX; player.y = targetY; player.isDismounting = false;
                player.targetX = null; player.targetY = null; player.onGround = true;
                player.currentLadderId = null; player.ladderGrabCooldown = 15;
                player.justDismountedCooldown = 5;
            } else { player.x += (dx / distance) * speed; player.y += (dy / distance) * speed; }
            return;
        }

        // --- NEW PHYSICS ENGINE START ---
        // 1. Scene Analysis (Optimized Spatial Query)
        const playerGridX = Math.floor((player.x + player.width / 2) / TILE_SIZE);
        const playerGridY = Math.floor((player.y + player.height / 2) / TILE_SIZE);
        const nearbyAssets: PlacedAsset[] = [];
        // Increase search radius slightly slightly for reliability to 2
        for (let dy = -2; dy <= 2; dy++) {
            for (let dx = -2; dx <= 2; dx++) {
                const idx = getGridIndex(playerGridX + dx, playerGridY + dy);
                if (idx !== -1 && spatialGrid[idx]) {
                    nearbyAssets.push(...spatialGrid[idx]!);
                }
            }
        }

        // Build lists of solid platforms and ladders from nearby assets (avoid creating temporary arrays)
        interface PlatformCollider {
            x: number;
            y: number;
            mask: CollisionMask;
        }
        const platformColliders: PlatformCollider[] = [];
        const ladders: PlacedAsset[] = [];

        for (const p of nearbyAssets) {
            const type = assets[p.assetId]?.type;
            if (type === 'PLATFORM' || (type === 'DOOR' && !player.hasKey)) {
                // Use cached collision mask instead of generating one
                const maskKey = `${p.x},${p.y}`;
                const cachedMask = collisionMaskCache.get(maskKey);
                if (cachedMask) {
                    platformColliders.push({ x: p.x, y: p.y, mask: cachedMask });
                }
            } else if (type === 'LADDER') {
                ladders.push(p);
            } else if (type === 'LEVEL_LADDER') {
                // Only treat as ladder if no gems remain
                // Note: localLevelData is filtered by collectedAssetIds in gameLoop, so we can check it directly
                // But updatePhysics uses memoizedSpatialGrid? nearbyAssets comes from spatialGrid.
                // Let's use localLevelData for gem count check as it's cleaner.
                const hasRemainingGems = localLevelData.some(p => assets[p.assetId]?.type === 'GEM');
                if (!hasRemainingGems) {
                    ladders.push(p);
                }
            }
        }

        // SIMPLE BYPASS: More lenient range to prevent falling out during grab
        const pressingDownNearLadder = (player.state === 'IDLE' || player.state === 'RUN') &&
            input.down &&
            ladders.some(l => {
                const feetY = player.y + player.height;
                const playerLeft = player.x;
                const playerRight = player.x + player.width;
                const overlapLeft = Math.max(playerLeft, l.x);
                const overlapRight = Math.min(playerRight, l.x + TILE_SIZE);
                const overlapWidth = overlapRight - overlapLeft;
                // Allow wider vertical range (up to 6 pixels below) to prevent falling out during grab
                return overlapWidth >= 2 && feetY >= l.y && feetY <= l.y + 6;
            });

        const inClimbTransition = player.state === 'CLIMB' && player.ladderSidewaysCooldown > 0;
        const bypassCollision = pressingDownNearLadder || inClimbTransition;

        const isPlayerSolid = (x: number, y: number, ignoreMask = false): boolean => {
            // Bypass ALL collision when near ladder pressing down OR during climb transition
            if (bypassCollision) {
                return false;
            }

            const px = x, py = y, w = player.width, h = player.height;

            for (const collider of platformColliders) {
                // First do AABB check
                if (px >= collider.x + TILE_SIZE || px + w <= collider.x ||
                    py >= collider.y + TILE_SIZE || py + h <= collider.y) {
                    continue; // No overlap
                }

                if (ignoreMask) return true; // Treat as solid rectangle if ignoring mask

                // Pixel-perfect check using collision mask
                const xMin = Math.max(px, collider.x);
                const xMax = Math.min(px + w, collider.x + TILE_SIZE);
                const yMin = Math.max(py, collider.y);
                const yMax = Math.min(py + h, collider.y + TILE_SIZE);

                for (let checkY = yMin; checkY < yMax; checkY++) {
                    for (let checkX = xMin; checkX < xMax; checkX++) {
                        const maskX = Math.floor(checkX - collider.x);
                        const maskY = Math.floor(checkY - collider.y);

                        if (maskX >= 0 && maskX < TILE_SIZE && maskY >= 0 && maskY < TILE_SIZE) {
                            if (collider.mask[maskY][maskX]) {
                                return true; // Collision detected
                            }
                        }
                    }
                }
            }

            return false;
        };

        const nearbyInteractiveAssets = nearbyAssets.filter(p => {
            const asset = assets[p.assetId];
            if (!asset) return false;
            const interactiveTypes: AssetType[] = ['SPIKE', 'SPRING', 'GEM', 'KEY', 'PILL', 'DOOR', 'CHEST', 'TELEPORTER'];
            return interactiveTypes.includes(asset.type);
        });

        // ------------------------------------------------------------------
        // NEW: Calculate Grounded State BEFORE Physics Helpers
        // ------------------------------------------------------------------

        // Check if standing on top of a ladder (treat ladder tops as solid ground)
        const feetY = player.y + player.height;

        let isOnLadderTop = ladders.some(l => {
            // Check horizontal overlap
            if (!(player.x + player.width > l.x && player.x < l.x + TILE_SIZE)) return false;

            // Check feet are at the top of this ladder
            if (!(feetY >= l.y && feetY <= l.y + 2)) return false;

            // Logic for Solid Ladder Top:
            // 1. Always solid if it's a Top Ladder (no ladder above)
            const hasLadderAbove = ladders.some(above =>
                above.x === l.x && above.y === l.y - TILE_SIZE
            );

            if (!hasLadderAbove) return true;

            // 2. Middle Ladders are solid ONLY if we are currently "Walking" (IDLE/RUN)
            // AND we are NOT pressing down (User request: "unless the user presses the down key")
            const isWalking = player.state === 'IDLE' || player.state === 'RUN';
            if (isWalking && !input.down) {
                return true;
            }

            return false;
        });

        // Bypass ladder top collision when bypassing all collision
        if (bypassCollision) {
            isOnLadderTop = false;
        }

        // Current Grounded State (at start of physics frame)
        // Used by moveY to determine if we should "stick" to middle ladders
        let isGrounded = isPlayerSolid(player.x, player.y + 1) || isOnLadderTop;

        // 2. Physics Helpers
        const moveX = (amount: number) => {
            player.remainderX += amount;
            let move = Math.round(player.remainderX);
            if (move !== 0) {
                player.remainderX -= move;
                const sign = Math.sign(move);
                while (move !== 0) {
                    const nextX = player.x + sign;
                    if (!isPlayerSolid(nextX, player.y)) {
                        player.x += sign;
                        move -= sign;
                    } else {
                        // During collision bypass, ignore ALL collision response
                        if (bypassCollision) {
                            player.x += sign;
                            move -= sign;
                            continue;
                        }

                        // Collision - Corner Correction (inline loop to avoid filter allocation)
                        let corrected = false;
                        if (Math.abs(amount) > 0.01) {
                            for (const wall of platformColliders) {
                                // Check if this platform is being hit
                                if (!(nextX < wall.x + TILE_SIZE && nextX + player.width > wall.x &&
                                    player.y < wall.y + TILE_SIZE && player.y + player.height > wall.y)) continue;

                                const overlapTop = (player.y + player.height) - wall.y;
                                const overlapBottom = (wall.y + TILE_SIZE) - player.y;

                                // Slide Up (Floor Corner)
                                if (overlapTop > 0 && overlapTop <= CORNER_CORRECTION && !isPlayerSolid(nextX, wall.y - player.height)) {
                                    player.y = wall.y - player.height;
                                    player.x += sign;
                                    move -= sign;
                                    corrected = true;
                                    break;
                                }
                                // Slide Down (Ceiling Corner)
                                else if (overlapBottom > 0 && overlapBottom <= CORNER_CORRECTION && !isPlayerSolid(nextX, wall.y + TILE_SIZE)) {
                                    player.y = wall.y + TILE_SIZE;
                                    player.x += sign;
                                    move -= sign;
                                    corrected = true;
                                    break;
                                }
                            }
                        }

                        if (!corrected) {
                            player.vx = 0;
                            player.remainderX = 0;
                            break;
                        }
                    }
                }
            }
        };

        const moveY = (amount: number) => {
            player.remainderY += amount;
            let move = Math.round(player.remainderY);
            if (move !== 0) {
                player.remainderY -= move;
                const sign = Math.sign(move);
                while (move !== 0) {
                    const nextY = player.y + sign;

                    // NEW: One-way collision with Ladder Tops (jump-through platform behavior)
                    // Only collide if moving DOWN, NOT pressing DOWN, and crossing the ladder top boundary
                    let hitLadderTop = false;
                    if (sign > 0 && !input.down && !bypassCollision) {
                        const feetY = player.y + player.height;
                        const nextFeetY = nextY + player.height;

                        hitLadderTop = ladders.some(l => {
                            // 1. Must check horizontal overlap
                            if (player.x + player.width <= l.x || player.x >= l.x + TILE_SIZE) return false;

                            // 2. Ladder Logic:
                            // Optimization: Check for ladder above in 'ladders' list
                            const hasLadderAbove = ladders.some(above =>
                                above.x === l.x && above.y === l.y - TILE_SIZE
                            );

                            // If it is a MIDDLE ladder (has ladder above), 
                            // we ONLY collide if we were grounded at the start of the frame (Walking onto it)
                            if (hasLadderAbove && !isGrounded) return false;

                            // 3. Must be crossing the boundary from above (or exactly at)
                            // feetY <= l.y means we are currently ON or ABOVE the line
                            // nextFeetY > l.y means we are attempting to cross BELOW the line
                            return feetY <= l.y && nextFeetY > l.y;
                        });
                    }

                    if (!isPlayerSolid(player.x, nextY) && !hitLadderTop) {
                        player.y += sign;
                        move -= sign;
                    } else {
                        // During collision bypass, ignore ALL collision response
                        if (bypassCollision) {
                            player.y += sign;
                            move -= sign;
                            continue;
                        }

                        // Collision
                        // Ceiling Correction (X Nudge) - inline loop to avoid filter allocation
                        let corrected = false;
                        if (sign < 0) { // Moving Up hitting ceiling
                            for (const wall of platformColliders) {
                                // Check if this platform is being hit
                                if (!(player.x < wall.x + TILE_SIZE && player.x + player.width > wall.x &&
                                    nextY < wall.y + TILE_SIZE && nextY + player.height > wall.y)) continue;

                                const overlapLeft = (player.x + player.width) - wall.x;
                                const overlapRight = (wall.x + TILE_SIZE) - player.x;

                                if (overlapLeft <= CORNER_CORRECTION && !isPlayerSolid(wall.x - player.width, nextY)) {
                                    player.x = wall.x - player.width;
                                    player.y += sign;
                                    move -= sign;
                                    corrected = true;
                                    break;
                                } else if (overlapRight <= CORNER_CORRECTION && !isPlayerSolid(wall.x + TILE_SIZE, nextY)) {
                                    player.x = wall.x + TILE_SIZE;
                                    player.y += sign;
                                    move -= sign;
                                    corrected = true;
                                    break;
                                }
                            }
                        } else {
                            player.vy = 0;
                            player.remainderY = 0;
                        }

                        if (!corrected) {
                            player.vy = 0;
                            player.remainderY = 0;
                            break;
                        }
                    }
                }
            }
        };

        // 3. State Machine Logic

        // NOTE: isGrounded and isOnLadderTop are now calculated ABOVE the Physics Helpers
        // to support correct "Walk onto Ladder" physics.

        // Check ladder overlap - include when player's feet are at the top of a ladder (for climbing down)
        const ladderOverlap = ladders.find(l =>
            player.x + player.width / 2 >= l.x && player.x + player.width / 2 <= l.x + TILE_SIZE &&
            (
                // Normal overlap (center inside ladder)
                (player.y + player.height / 2 >= l.y && player.y + player.height / 2 <= l.y + TILE_SIZE) ||
                // Standing on top of ladder (feet at ladder top)
                (feetY >= l.y && feetY <= l.y + 2)
            )
        );

        // Check for ladder grab when pressing down - requires at least 2 pixels of horizontal overlap
        const canGrabLadderDown = (ladder: PlacedAsset): boolean => {
            const playerLeft = player.x;
            const playerRight = player.x + player.width;
            const ladderLeft = ladder.x;
            const ladderRight = ladder.x + TILE_SIZE;

            // Calculate horizontal overlap
            const overlapLeft = Math.max(playerLeft, ladderLeft);
            const overlapRight = Math.min(playerRight, ladderRight);
            const overlapWidth = overlapRight - overlapLeft;

            // Check if at least 2 pixels overlap horizontally
            if (overlapWidth < 2) return false;

            // Check vertical overlap (feet at or above ladder top) - wider tolerance to prevent falling out
            return feetY >= ladder.y && feetY <= ladder.y + 6;
        };

        if (player.jumpCooldown > 0) player.jumpCooldown--;

        switch (player.state) {
            case 'IDLE':
            case 'RUN':
                // CHECK LADDER GRAB FIRST (before grounded check that would cause FALL)
                // Pressing DOWN: Check for 2+ pixel overlap with ladder
                if (input.down) {
                    const downLadder = ladders.find(l => canGrabLadderDown(l));
                    if (downLadder) {
                        player.state = 'CLIMB';
                        player.isClimbing = true;
                        player.ladderSidewaysCooldown = 8;
                        player.transitionStartX = player.x;
                        player.transitionTargetX = downLadder.x; // Lock target to prevent teleportation
                        break;
                    }
                }

                // Now check if grounded (after ladder grab attempt)
                if (!isGrounded) {
                    player.state = 'FALL';
                    player.coyoteTime = 8;
                    player.fallStartY = player.y; // Track fall start for landing sound
                    break; // Must break here or the code below will reset state to IDLE
                } else {
                    player.coyoteTime = 8;
                }

                if (physics.canJump && input.space && !prevInput.current.space) {
                    player.vy = physics.jumpForce;
                    player.state = 'JUMP';
                    player.fallStartY = player.y; // Track start for landing sound
                    playJumpSound();
                    player.coyoteTime = 0;
                    player.onGround = false;
                }

                // Pressing UP: Use normal ladder overlap (center-based)
                if (input.up && ladderOverlap) {
                    // Check if at or above the top of this ladder
                    const ladderTopY = ladderOverlap.y - player.height;
                    const isAtOrAboveLadderTop = player.y <= ladderTopY + 2;

                    if (isAtOrAboveLadderTop) {
                        // Check if there's a ladder above
                        const hasLadderAbove = ladders.some(l =>
                            l.x === ladderOverlap.x && l.y === ladderOverlap.y - TILE_SIZE
                        );

                        // Only allow climbing up if there's a ladder above
                        if (hasLadderAbove) {
                            player.state = 'CLIMB';
                            player.isClimbing = true;
                            player.ladderSidewaysCooldown = 8;

                            // Store start and target positions for smooth horizontal centering
                            player.transitionStartX = player.x;
                            player.transitionTargetX = ladderOverlap.x;
                            break;
                        }
                    } else {
                        // Not at top, allow climbing up
                        player.state = 'CLIMB';
                        player.isClimbing = true;
                        player.ladderSidewaysCooldown = 8;

                        // Store start and target positions for smooth horizontal centering
                        player.transitionStartX = player.x;
                        player.transitionTargetX = ladderOverlap.x;
                        break;
                    }
                }

                // Skip edge sliding when pressing down to mount a ladder (prevents jiggle)
                if (!pressingDownNearLadder) {
                    // Check for edge sliding (50% overhang)
                    let slideDirection = 0;
                    const playerCenterX = player.x + player.width / 2;
                    const playerBottom = player.y + player.height;

                    // Find edge bounds from supporting platforms (avoid filter/map allocations)
                    let leftMostEdge = Infinity;
                    let rightMostEdge = -Infinity;
                    let hasSupport = false;

                    // Check platforms
                    for (const p of platformColliders) {
                        const onTopOfPlatform = playerBottom >= p.y - 1 && playerBottom <= p.y + 1;
                        if (!onTopOfPlatform) continue;
                        if (!(player.x < p.x + TILE_SIZE && player.x + player.width > p.x)) continue;
                        hasSupport = true;
                        if (p.x < leftMostEdge) leftMostEdge = p.x;
                        if (p.x + TILE_SIZE > rightMostEdge) rightMostEdge = p.x + TILE_SIZE;
                    }

                    // Check ladder tops
                    for (const l of ladders) {
                        const onLadderTop = playerBottom >= l.y - 1 && playerBottom <= l.y + 1;
                        if (!onLadderTop) continue;
                        // Check if this is a top ladder (no ladder above)
                        let hasLadderAbove = false;
                        for (const above of ladders) {
                            if (above.x === l.x && above.y === l.y - TILE_SIZE) {
                                hasLadderAbove = true;
                                break;
                            }
                        }
                        if (hasLadderAbove) {
                            // If pressing down, we interpret this as "wanting to climb/fall", 
                            // so we DON'T treat it as support (Edge Sliding shouldn't apply).
                            // But if NOT pressing down, we treat it as solid support (matching collision logic),
                            // so we consider it valid support for Edge Sliding checks.
                            if (input.down) continue;
                        }
                        if (!(player.x < l.x + TILE_SIZE && player.x + player.width > l.x)) continue;
                        hasSupport = true;
                        if (l.x < leftMostEdge) leftMostEdge = l.x;
                        if (l.x + TILE_SIZE > rightMostEdge) rightMostEdge = l.x + TILE_SIZE;
                    }

                    // Check if player center is beyond platform edges
                    if (hasSupport) {
                        // Check if 50% or more is hanging off left edge
                        if (playerCenterX < leftMostEdge) {
                            slideDirection = -1;
                        }
                        // Check if 50% or more is hanging off right edge
                        else if (playerCenterX > rightMostEdge) {
                            slideDirection = 1;
                        }
                    }

                    const dir = (input.left ? -1 : 0) + (input.right ? 1 : 0);

                    // Apply edge sliding if detected and not actively moving against it
                    // Apply edge sliding if detected and not actively moving against it
                    if (slideDirection !== 0 && dir === 0) {
                        // Only slide if NO input is pressed (passive slip)
                        player.vx = slideDirection * physics.playerSpeed * 0.3; // Slower slide speed
                        player.state = 'RUN';
                        player.facingDirection = slideDirection as 1 | -1;
                    } else if (dir !== 0) {
                        // Active movement (running off edge OR running back) - full control
                        player.state = 'RUN';
                        player.vx += dir * physics.playerSpeed * 0.2;
                        if (Math.abs(player.vx) > physics.playerSpeed) player.vx = dir * physics.playerSpeed;
                        player.facingDirection = dir as 1 | -1;
                    } else {
                        // Idle (no slide detected, no input)
                        player.state = 'IDLE';
                        player.vx *= (1 - physics.friction);
                        if (Math.abs(player.vx) < 0.05) player.vx = 0;
                    }
                } else {  // Close if (!pressingDownNearLadder)
                    // When pressing down near ladder, keep player stable (no edge sliding)
                    player.state = 'IDLE';
                    player.vx = 0;
                }

                moveX(player.vx);
                moveY(player.vy);
                break;

            case 'JUMP':
            case 'FALL':
                if (player.coyoteTime > 0) player.coyoteTime--;
                if (isGrounded && player.vy >= 0) {
                    player.state = 'IDLE';
                    player.vy = 0;
                    // Only play landing sound if fell more than 3 pixels
                    const fallDistance = player.y - player.fallStartY;
                    if (fallDistance > 3) {
                        playLandSound();
                    }
                }

                if (physics.canJump && input.space && !prevInput.current.space && player.coyoteTime > 0) {
                    player.vy = physics.jumpForce;
                    player.state = 'JUMP';
                    player.coyoteTime = 0;
                    playJumpSound();
                }

                if (ladderOverlap && (input.up || input.down) && player.justDismountedCooldown <= 0) {
                    player.state = 'CLIMB';
                    player.isClimbing = true;
                    player.ladderSidewaysCooldown = 8;

                    // Store target X to prevent teleportation
                    player.transitionTargetX = ladderOverlap.x;

                    // Check if off-center - start smooth transition
                    const distanceFromCenter = Math.abs(player.x - ladderOverlap.x);
                    if (distanceFromCenter > 0.5) {
                        player.isTransitioningToLadder = true;
                        player.transitionProgress = 0;
                        player.transitionStartX = player.x;
                        player.transitionStartY = player.y;
                        player.transitionDirection = input.down ? 'down' : 'up';
                    } else {
                        player.x = ladderOverlap.x;
                        // IMPORTANT: Update StartX to match current position to prevent stale interpolation
                        player.transitionStartX = ladderOverlap.x;
                        player.vx = 0; player.vy = 0;
                    }
                }

                if (Math.abs(player.x - (prevInput.current as any).lastX) > 10) {
                    // Hacky way to detect large jumps. Needs prevX storage which we don't nicely have here. 
                    // Ignoring for now, relying on ENTER log.
                }

                player.vy += physics.gravity;
                if (player.vy > MAX_FALL_SPEED) player.vy = MAX_FALL_SPEED;

                const airDir = (input.left ? -1 : 0) + (input.right ? 1 : 0);
                if (airDir !== 0) {
                    // If within coyote time, use ground acceleration (0.2) to prevent edge slowdown
                    // Otherwise use air acceleration (0.1)
                    const accel = player.coyoteTime > 0 ? 0.2 : 0.1;
                    player.vx += airDir * physics.playerSpeed * accel;
                    if (Math.abs(player.vx) > physics.playerSpeed) player.vx = airDir * physics.playerSpeed;
                    player.facingDirection = airDir as 1 | -1;
                } else {
                    player.vx *= 0.95;
                }

                moveX(player.vx);
                moveY(player.vy);
                break;

            case 'CLIMB':
                // Find the current ladder the player is on (PRIORITIZE Max Overlap)
                let currentLadder = ladders.reduce((best, current) => {
                    const getOverlap = (l: PlacedAsset) => {
                        const overlapLeft = Math.max(player.x, l.x);
                        const overlapRight = Math.min(player.x + player.width, l.x + TILE_SIZE);
                        const width = Math.max(0, overlapRight - overlapLeft);
                        const overlapTop = Math.max(player.y, l.y);
                        const overlapBottom = Math.min(player.y + player.height, l.y + TILE_SIZE);
                        const height = Math.max(0, overlapBottom - overlapTop);
                        return width * height;
                    };

                    if (!best) return current;

                    const bestOverlap = getOverlap(best);
                    const currentOverlap = getOverlap(current);

                    if (currentOverlap > bestOverlap) return current;
                    if (currentOverlap < bestOverlap) return best;

                    // Tie-breaker: Prefer current ladder if we're already on it (hysteresis) or facing direction?
                    // Actually, just prefer the one closest to center X if overlaps are equal (rare)
                    const bestDist = Math.abs((best.x + TILE_SIZE / 2) - (player.x + player.width / 2));
                    const currentDist = Math.abs((current.x + TILE_SIZE / 2) - (player.x + player.width / 2));
                    return currentDist < bestDist ? current : best;
                }, null as PlacedAsset | null);

                // SANITY CHECK: Ensure we actually have horizontal overlap with the chosen ladder.
                // This prevents snapping to a "ghost" ladder found in the spatial grid that is actually far away
                // (e.g. if I am at x=72 but the reduce picked a ladder at x=3 because it was in the list and nothing else overlapped).
                if (currentLadder) {
                    const overlapLeft = Math.max(player.x, currentLadder.x);
                    const overlapRight = Math.min(player.x + player.width, currentLadder.x + TILE_SIZE);
                    const overlapWidth = Math.max(0, overlapRight - overlapLeft);
                    // If we physically don't touch it horizontally, invalid.
                    // If we physically don't touch it horizontally, invalid.
                    const centerDist = Math.abs((player.x + 4) - (currentLadder.x + 4));
                    // Strict check: Must be within 6px of center (assuming 8px tiles)
                    // If TILE_SIZE is 8, overlap means center diff < 8.
                    // If TILE_SIZE is 16, center diff < 16.
                    if (overlapWidth <= 0.1 || (centerDist > TILE_SIZE + 2)) {
                        currentLadder = null;
                        // Also clear any pending transition if we lose the ladder
                        player.transitionTargetX = null;
                        player.ladderSidewaysCooldown = 0;
                    }
                }

                // Extra Safety: If ladderSidewaysCooldown is active but currentLadder is null, kill it.
                if (!currentLadder && player.ladderSidewaysCooldown > 0) {
                    player.ladderSidewaysCooldown = 0;
                    player.transitionTargetX = null;
                }

                // Check for Level Ladder Win Condition
                if (currentLadder && assets[currentLadder.assetId]?.type === 'LEVEL_LADDER') {
                    // If player is climbing Level Ladder and reaches the top of the screen
                    if (player.y < 0) {
                        playWinSound();
                        if (isLastLevel) { player.hasWon = true; setGameState('won'); } else { onLevelComplete(); }
                        break;
                    }
                }

                // Check if there's a ladder above the current one
                const hasLadderAbove = currentLadder && ladders.some(l =>
                    l.x === currentLadder.x && l.y === currentLadder.y - TILE_SIZE
                );

                // Handle smooth HORIZONTAL centering during ladder grab cooldown
                if (player.ladderSidewaysCooldown > 0 && player.transitionStartX !== undefined) {
                    // Check if currentLadder became invalid during transition
                    if (!currentLadder && player.ladderSidewaysCooldown > 0) {
                        // Zombie transition! Cancel immediately.

                        player.ladderSidewaysCooldown = 0;
                        player.transitionTargetX = null;
                        player.vx = 0;
                        // Let the Zombie Check below handle the state exit
                    }

                    if (currentLadder) {

                        const TRANSITION_DURATION = 8; // frames for smooth horizontal centering
                        const progress = TRANSITION_DURATION - player.ladderSidewaysCooldown;

                        if (progress < TRANSITION_DURATION) {
                            // Smoothly interpolate ONLY horizontal position
                            const t = progress / TRANSITION_DURATION;
                            const easeT = t * t * (3 - 2 * t); // Smoothstep easing

                            // Use locked target X to prevent teleportation when moving between ladder tiles
                            const targetX = player.transitionTargetX;
                            if (targetX !== null && targetX !== undefined) {
                                player.x = player.transitionStartX! + (targetX - player.transitionStartX!) * easeT;
                                player.vx = 0;
                            }

                            // Vertical movement continues normally based on input
                            // Don't break - allow normal vertical climbing logic below
                        } else {
                            // Transition complete - check if this was a ladder exit transition
                            const hasLadderAbove = ladders.some(l =>
                                l.x === currentLadder.x && l.y === currentLadder.y - TILE_SIZE
                            );
                            const targetY = currentLadder.y - player.height;
                            const isOffLadder = Math.abs(player.x - currentLadder.x) > 2; // Moved away from ladder X
                            const hasBypass = player.transitionBypassPlatformY !== null;

                            if (!hasLadderAbove && hasBypass && isOffLadder) {
                                // This was an exit transition - complete it and preserve momentum
                                player.x = player.transitionTargetX;
                                player.y = targetY; // Snap to platform top
                                // Push player up if stuck in collision
                                while (isPlayerSolid(player.x, player.y) && player.y > targetY - 4) {
                                    player.y--;
                                }
                                // Calculate exit direction and apply horizontal momentum
                                const exitDirection = Math.sign(player.transitionTargetX - player.transitionStartX);
                                player.vy = 0;
                                player.vx = exitDirection * physics.playerSpeed; // Continue moving horizontally
                                player.state = 'RUN';
                                player.isClimbing = false;
                                player.facingDirection = exitDirection as 1 | -1;
                                player.ladderExitTimer = 0;
                                player.ladderExitDirection = 0;
                                player.justDismountedCooldown = 8;
                                player.transitionBypassPlatformY = null;
                                break;
                            }
                        }
                        // Continue to vertical movement handling (don't break)
                    }
                }

                // Handle jump off ladder
                if (input.space && !prevInput.current.space) {
                    player.state = 'JUMP';
                    player.vy = physics.jumpForce;
                    player.vx = 0;
                    player.isClimbing = false;
                    player.ladderExitTimer = 0;
                    player.ladderExitDirection = 0;
                    player.transitionBypassPlatformY = null;
                    playJumpSound();
                    break;
                }

                if (player.x !== (prevInput.current as any).lastPhysicsX) {
                    const diff = player.x - ((prevInput.current as any).lastPhysicsX || player.x);
                    if (Math.abs(diff) > 16) {
                        const wasTeleport = player.lastTeleporterId !== null && Math.abs(diff) > 32;

                        console.error(`[PHYSICS_DEBUG] TELEPORT DETECTED! Frame:${gameLoopFrameCount.current}
                         OldX: ${(prevInput.current as any).lastPhysicsX?.toFixed(2)} -> NewX: ${player.x.toFixed(2)} (Diff: ${diff.toFixed(2)})
                         State: ${player.state} IsClimbing: ${player.isClimbing}
                         LadderID: ${currentLadder?.id} LadderX: ${currentLadder?.x}
                         TransitionTargetX: ${player.transitionTargetX} StartX: ${player.transitionStartX}
                         LadderCooldown: ${player.ladderSidewaysCooldown}
                         Input: Left=${input.left} Right=${input.right} Up=${input.up} Down=${input.down}
                         REVERTING: ${!wasTeleport}
                         `);

                        if (!wasTeleport && (prevInput.current as any).lastPhysicsX !== undefined) {
                            player.x = (prevInput.current as any).lastPhysicsX;
                            player.vx = 0;
                        }
                    }
                }
                (prevInput.current as any).lastPhysicsX = player.x;

                // --- SAFETY: Zombie Climb Check ---
                // If we are climbing but have no valid ladder (e.g. rejected by overlap check),
                // we must NOT continue in CLIMB state.
                if (!currentLadder && player.ladderSidewaysCooldown <= 0) {

                    player.state = 'FALL';
                    player.isClimbing = false;
                    player.vy = 0;
                    player.vx = 0;
                    break; // Exit switch
                }

                // Check if we're in an exit transition - if so, continue climbing regardless of input
                const inExitTransition = player.ladderSidewaysCooldown > 0 && player.transitionBypassPlatformY !== null;


                if (inExitTransition) {
                    // During exit transition, check if we've reached the top or lost the ladder
                    if (!currentLadder) {
                        // Lost the ladder completely - exit to idle/fall
                        player.state = isGrounded ? 'IDLE' : 'FALL';
                        player.isClimbing = false;
                        player.vy = isGrounded ? 0 : 0;
                        player.vx = 0;
                        player.fallStartY = player.y;
                        player.ladderExitTimer = 0;
                        player.ladderExitDirection = 0;
                        player.ladderSidewaysCooldown = 0;
                        player.transitionBypassPlatformY = null;
                        break;
                    }

                    // Check if we've reached the top of the ladder
                    if (!hasLadderAbove) {
                        const targetY = currentLadder.y - player.height;
                        // Stop climbing if we've reached or passed the top
                        if (player.y <= targetY) {
                            player.y = targetY;
                            // Push player up if stuck in collision
                            while (isPlayerSolid(player.x, player.y) && player.y > targetY - 4) {
                                player.y--;
                            }
                            player.vy = 0;
                            player.state = 'IDLE';
                            player.isClimbing = false;
                            player.ladderExitTimer = 0;
                            player.ladderExitDirection = 0;
                            player.justDismountedCooldown = 8;
                            player.transitionBypassPlatformY = null;
                            break;
                        }
                    }

                    // Safe to continue climbing during transition
                    player.vy = -LADDER_CLIMB_SPEED;
                    // Apply movement during transition
                    moveY(player.vy);
                    moveX(player.vx);
                    // Skip other ladder logic during exit transition
                    break;
                }

                // Normal ladder logic (only runs when NOT in exit transition)
                if (input.up) {
                    // Normal ladder climbing when NOT in exit transition
                    if (!currentLadder) {
                        // Lost the ladder (moved too far sideways), fall off
                        player.state = 'FALL';
                        player.isClimbing = false;
                        player.vy = 0;
                        player.fallStartY = player.y;
                        player.ladderExitTimer = 0;
                        player.ladderExitDirection = 0;
                        player.transitionBypassPlatformY = null;
                        break;
                    }

                    // Check if at top of ladder BEFORE moving
                    if (!hasLadderAbove) {
                        const targetY = currentLadder.y - player.height;

                        // Check if pressing horizontal direction to exit onto platform
                        const horizontalInput = (input.left ? -1 : 0) + (input.right ? 1 : 0);
                        const isNearTop = player.y <= targetY + LADDER_CLIMB_SPEED;

                        if (horizontalInput !== 0 && isNearTop) {
                            // Player wants to exit to the side - check for platform
                            const exitX = currentLadder.x + horizontalInput * TILE_SIZE;
                            const platformAtExit = platformColliders.find(p =>
                                p.x === exitX && p.y === currentLadder.y
                            );

                            if (platformAtExit && player.ladderSidewaysCooldown === 0) {
                                // Start smooth exit transition to platform
                                // DON'T snap Y yet - let player continue climbing smoothly
                                player.transitionStartX = player.x;
                                player.transitionTargetX = exitX;
                                player.ladderSidewaysCooldown = 8;
                                player.transitionBypassPlatformY = currentLadder.y; // Bypass platform collision during exit
                                player.vy = -LADDER_CLIMB_SPEED; // Continue climbing up
                                // Stay in CLIMB state to use horizontal interpolation
                            } else if (!platformAtExit) {
                                // No platform there, just exit normally upward
                                player.y = targetY;
                                while (isPlayerSolid(player.x, player.y) && player.y > targetY - 4) {
                                    player.y--;
                                }
                                player.vy = 0;
                                player.vx = 0;
                                player.state = 'IDLE';
                                player.isClimbing = false;
                                player.ladderExitTimer = 0;
                                player.ladderExitDirection = 0;
                                player.justDismountedCooldown = 8;
                                player.transitionBypassPlatformY = null;
                                break;
                            }
                        } else if (player.y <= targetY && player.ladderSidewaysCooldown === 0) {
                            // Already at or above the top - mount on top (no horizontal input)
                            player.y = targetY;
                            // Push player up if stuck in collision
                            while (isPlayerSolid(player.x, player.y) && player.y > targetY - 4) {
                                player.y--;
                            }
                            player.vy = 0;
                            player.vx = 0;
                            player.state = 'IDLE';
                            player.isClimbing = false;
                            player.ladderExitTimer = 0;
                            player.ladderExitDirection = 0;
                            player.justDismountedCooldown = 8;
                            player.transitionBypassPlatformY = null;
                            break;
                        } else {
                            // Not at top yet, but check if next movement would overshoot
                            // Allow moving up even during transition (cooldown > 0)

                            const nextY = player.y - LADDER_CLIMB_SPEED;
                            if (nextY <= targetY) {
                                // Would overshoot, so just snap to top
                                player.y = targetY;
                                // Push player up if stuck in collision
                                while (isPlayerSolid(player.x, player.y) && player.y > targetY - 4) {
                                    player.y--;
                                }
                                player.vy = 0;
                                player.vx = 0;
                                player.state = 'IDLE';
                                player.isClimbing = false;
                                player.ladderExitTimer = 0;
                                player.ladderExitDirection = 0;
                                player.justDismountedCooldown = 8;
                                player.transitionBypassPlatformY = null;
                                break;
                            } else {
                                // Safe to move up
                                player.vy = -LADDER_CLIMB_SPEED;
                            }
                        }
                    } else {
                        // Has ladder above, safe to move up
                        player.vy = -LADDER_CLIMB_SPEED;
                    }
                } else if (input.down) {
                    // Don't exit to platform if during ladder grab cooldown (mounting from platform edge)
                    if (isGrounded && !ladderOverlap && player.ladderSidewaysCooldown === 0) {
                        // Push player up if stuck in collision when exiting down to platform
                        while (isPlayerSolid(player.x, player.y)) {
                            player.y--;
                        }
                        player.vy = 0;
                        player.vx = 0;
                        player.state = 'IDLE';
                        player.isClimbing = false;
                        player.ladderExitTimer = 0;
                        player.ladderExitDirection = 0;
                        player.transitionBypassPlatformY = null;
                        break;
                    } else {
                        player.vy = LADDER_CLIMB_SPEED;
                    }
                } else {
                    player.vy = 0;
                }

                // Handle horizontal movement on ladder
                if ((input.left || input.right) && player.ladderSidewaysCooldown <= 0) {
                    const sideDir = input.left ? -1 : 1;
                    // Allow horizontal movement only after cooldown
                    player.vx = sideDir * LADDER_HORIZONTAL_SPEED;
                    player.facingDirection = sideDir as 1 | -1;
                } else {
                    // Center player on ladder when not moving horizontally or during cooldown
                    // BUT: Don't snap during grab cooldown - let smooth interpolation handle it
                    if (currentLadder && player.ladderSidewaysCooldown === 0) {
                        player.x = currentLadder.x;
                    }
                    player.vx = 0;
                }

                // Clear bypass when cooldown expires
                if (player.ladderSidewaysCooldown === 0 && player.transitionBypassPlatformY !== null) {
                    player.transitionBypassPlatformY = null;
                }

                // Apply movement
                moveY(player.vy);
                moveX(player.vx);

                // After movement, check for adjacent ladder switching or falling off
                if (currentLadder && (input.left || input.right)) {
                    const sideDir = input.left ? -1 : 1;
                    const playerCenter = player.x + player.width / 2;
                    const ladderCenter = currentLadder.x + TILE_SIZE / 2;
                    const distanceFromCenter = Math.abs(playerCenter - ladderCenter);
                    // Determine if we have moved past the edge of the current ladder
                    // (User req: "switch ladders when more than half of the players sprite passes over")
                    const crossedMidpoint = (sideDir === -1 && playerCenter < currentLadder.x) ||
                        (sideDir === 1 && playerCenter > currentLadder.x + TILE_SIZE);

                    // Check for adjacent ladder in the direction we're moving regardless of crossing
                    // We need to know if it exists to allow movement
                    const nextLadderX = currentLadder.x + sideDir * TILE_SIZE;
                    const adjacentLadder = ladders.find(l =>
                        Math.abs(l.x - nextLadderX) < 4 &&
                        Math.abs(l.y - player.y) < TILE_SIZE
                    );

                    if (adjacentLadder) {
                        // User Req: "switch ladders when more than half of the players sprite passes over"
                        if (crossedMidpoint) {
                            // Snap to the adjacent ladder
                            player.x = adjacentLadder.x;
                            player.vx = 0;
                        }
                    } else {
                        // No adjacent ladder, check if we should fall off
                        // Fall off when 50% of sprite is outside the ladder edge
                        if (distanceFromCenter > TILE_SIZE / 2) {
                            player.state = 'FALL';
                            player.isClimbing = false;
                            player.vx = sideDir * physics.playerSpeed;
                            player.vy = 0;
                            player.fallStartY = player.y;
                            player.ladderExitTimer = 0;
                            player.ladderExitDirection = 0;
                            break;
                        }
                    }
                }

                // Check if still on ladder (for falling off bottom or exiting to platform)
                // BUT: Skip this check during ladder grab cooldown to allow mounting from edge
                if (player.ladderSidewaysCooldown === 0) {
                    const stillOnLadder = ladders.some(l =>
                        player.x + player.width / 2 >= l.x && player.x + player.width / 2 <= l.x + TILE_SIZE &&
                        player.y + player.height > l.y && player.y < l.y + TILE_SIZE
                    );
                    if (!stillOnLadder) {
                        // Left the ladder - check if grounded or falling
                        if (isGrounded) {
                            // Landed on platform below ladder
                            // Push player up if stuck in collision
                            while (isPlayerSolid(player.x, player.y)) {
                                player.y--;
                            }
                            player.state = 'IDLE';
                            player.isClimbing = false;
                            player.vx = 0;
                            player.vy = 0;
                            player.ladderExitTimer = 0;
                            player.ladderExitDirection = 0;
                        } else if (player.vy > 0) {
                            // Falling off ladder
                            player.state = 'FALL';
                            player.isClimbing = false;
                            player.fallStartY = player.y;
                            player.ladderExitTimer = 0;
                            player.ladderExitDirection = 0;
                        }
                    }
                }

                break;
        }



        player.onGround = (player.state === 'IDLE' || player.state === 'RUN');
        player.isClimbing = (player.state === 'CLIMB');

        isCurrentlyTouchingHazard = false;
        const collectedAssetIds = new Set<string>();

        // Re-using nearbyInteractiveAssets defined earlier
        for (const p of nearbyInteractiveAssets) {
            // Skip items already collected (tracked immediately in ref to prevent sound stutter)
            if (collectedItemsRef.current.has(p.id)) continue;

            const asset = assets[p.assetId]; if (!asset) continue;
            // Simple AABB first
            if (player.x < p.x + TILE_SIZE && player.x + player.width > p.x && player.y < p.y + TILE_SIZE && player.y + player.height > p.y) {
                switch (asset.type) {
                    case 'SPIKE': {
                        if (checkPixelCollision(
                            playerAsset,
                            { x: player.x, y: player.y, animationState: player.animationState, animationFrame: player.animationFrame, facingDirection: player.facingDirection },
                            asset,
                            { x: p.x, y: p.y }
                        )) {
                            isCurrentlyTouchingHazard = true;
                            if (!player.isSpikeImmune && !player.isInvincible && player.dying <= 0 && !player.isDead && player.vy >= 0) { player.dying = 30; player.vy = -2; playDeathSound(); }
                        }
                        break;
                    }
                    case 'SPRING': {
                        // Check pixel-perfect collision first
                        if (checkPixelCollision(
                            playerAsset,
                            { x: player.x, y: player.y, animationState: player.animationState, animationFrame: player.animationFrame, facingDirection: player.facingDirection },
                            asset,
                            { x: p.x, y: p.y }
                        )) {
                            const playerCenterX = player.x + player.width / 2;
                            const springCenterX = p.x + TILE_SIZE / 2;
                            const springBottom = p.y + TILE_SIZE;

                            // Check if player is approaching from below (jumping upward)
                            const approachingFromBelow = player.vy < 0;

                            if (approachingFromBelow) {
                                // When approaching from below, only activate if at least 5 pixels have passed through the bottom
                                // Player top at springBottom - 5 means 5 pixels have penetrated
                                const penetrationThreshold = 5;
                                const hasEnoughPenetration = player.y < (springBottom - penetrationThreshold);

                                if (!hasEnoughPenetration) {
                                    // Not enough penetration, don't activate spring
                                    break;
                                }
                            }

                            // Spring pixels are in rows 3-7 (p.y+3 to p.y+7)
                            // Top 3 rows are rows 3, 4, 5 (p.y+3 to p.y+5)
                            // Check if collision is happening in top portion by checking player's top position
                            const springTopPixelsEnd = p.y + 6; // End of row 5 (top 3 rows)

                            // If player is falling and their top is still above or at the top portion,
                            // they hit the top portion first (even if feet have penetrated deeper)
                            const isInTopPortion = player.vy >= 0 && player.y < springTopPixelsEnd;

                            if (isInTopPortion) {
                                // Top portion: bounce regardless of centering (pixel collision already confirmed)
                                player.y = p.y - player.height;
                                player.vy = physics.jumpForce * SPRING_BOUNCE_MULTIPLIER;
                                player.state = 'JUMP';
                                playSpringSound();
                            } else {
                                // Lower portion: only bounce if centered (pixel collision already confirmed)
                                if (Math.abs(playerCenterX - springCenterX) <= TILE_SIZE / 4) {
                                    player.y = p.y - player.height;
                                    player.vy = physics.jumpForce * SPRING_BOUNCE_MULTIPLIER;
                                    player.state = 'JUMP';
                                    playSpringSound();
                                }
                            }
                        }
                        break;
                    }
                    case 'GEM':
                        collectedItemsRef.current.add(p.id); // Track immediately
                        collectedAssetIds.add(p.id);
                        playCollectSound();
                        break;
                    case 'KEY':
                        player.hasKey = true;
                        collectedItemsRef.current.add(p.id);
                        collectedAssetIds.add(p.id);
                        playCollectSound();
                        break;
                    case 'PILL':
                        player.isSpikeImmune = true;
                        collectedItemsRef.current.add(p.id);
                        collectedAssetIds.add(p.id);
                        playCollectSound();
                        break;
                    case 'DOOR':
                        if (player.hasKey) {
                            collectedItemsRef.current.add(p.id);
                            collectedAssetIds.add(p.id);
                            player.hasKey = false;
                            playDoorOpenSound();
                        }
                        break;
                    case 'CHEST': if (!player.hasWon) { playWinSound(); if (isLastLevel) { player.hasWon = true; setGameState('won'); } else { onLevelComplete(); } } break;
                }
            }
        }

        // Legacy Physics Logic Removed

        const checkEnemyCollision = (ex: number, ey: number, assetId: string, options: { rotation?: number, facingDirection?: -1 | 1 } = {}) => {
            const enemyAsset = assets[assetId];
            if (enemyAsset) {
                if (checkPixelCollision(
                    playerAsset,
                    { x: player.x, y: player.y, animationState: player.animationState, animationFrame: player.animationFrame, facingDirection: player.facingDirection },
                    enemyAsset,
                    { x: ex, y: ey, rotation: options.rotation, facingDirection: options.facingDirection }
                )) {
                    isCurrentlyTouchingHazard = true;
                    if (!player.isSpikeImmune && !player.isInvincible && player.dying <= 0 && !player.isDead) { player.dying = 30; player.vy = -2; playDeathSound(); }
                }
            }
        }

        // --- Bad Man Interaction Logic ---
        badManStatesRef.current.forEach(badMan => {
            const badManAsset = assets[badMan.assetId];
            if (!badManAsset) return;

            // Check Collision
            if (checkPixelCollision(
                playerAsset,
                { x: player.x, y: player.y, animationState: player.animationState, animationFrame: player.animationFrame, facingDirection: player.facingDirection },
                badManAsset,
                { x: badMan.x, y: badMan.y, facingDirection: badMan.facingDirection }
            )) {
                const playerCenterX = player.x + player.width / 2;
                const badManCenterX = badMan.x + badMan.width / 2;
                const playerBottom = player.y + player.height;
                const badManCenterY = badMan.y + badMan.height / 2;
                const isFalling = player.vy > 0;

                // Stun Logic
                if (badMan.stunTimer > 0) {
                    // ALREADY STUNNED - INTERACTION

                    // Helper: Determine Side of Impact relative to Bad Man Center
                    // If Player Center < Bad Man Center -> Left Side Hit
                    const isLeftSideHit = playerCenterX < badManCenterX;
                    const pushDirection = isLeftSideHit ? 1 : -1; // Push OPPOSITE way (if hit left, push right)

                    // Determine if jump on top (approaching from above)
                    // Falling and feet are above badMan center
                    if (isFalling && playerBottom <= badManCenterY + 4) {
                        // --- SPLAT JUMP (Top Hit) ---
                        player.vy = -3.5;
                        player.y = badMan.y - player.height; // Snap to top
                        playJumpSound();

                        // Trigger Slide based on IMPACT SIDE (not player direction)
                        badMan.slideTimer = 8; // User req: 8 pixels
                        badMan.slideDirection = pushDirection;

                    } else {
                        // --- KICK (Side Hit) ---
                        // Trigger Slide
                        badMan.slideTimer = 8; // User req: 8 pixels
                        badMan.slideDirection = pushDirection;

                        // Bad Man Bounce (Pop up)
                        badMan.vy = -1;

                        // Player Bounce Back (Reaction Force)
                        // If pushed Right (1), Player bounces Left (-1)
                        player.x -= (2 * pushDirection);
                    }

                } else {
                    // NOT STUNNED - HAZARD OR STUN TRIGGER
                    // Stun Trigger: Falling AND Hitting Upper Half
                    const isUpperHalf = playerBottom < badManCenterY + 4; // Tolerance

                    if (isFalling && isUpperHalf) {
                        // TRIGGER STUN
                        badMan.stunTimer = 240; // Reduced to 4s (User req)
                        player.vy = -3.5;
                        player.y = badMan.y - player.height;
                        playJumpSound();
                    } else {
                        // KILL PLAYER
                        isCurrentlyTouchingHazard = true;
                        if (!player.isSpikeImmune && !player.isInvincible && player.dying <= 0 && !player.isDead) {
                            player.dying = 30; player.vy = -2; playDeathSound();
                        }
                    }
                }
            }
        });

        for (const enemy of enemyStatesRef.current) {
            // Custom collision logic for walking enemies to support bouncing
            const enemyAsset = assets[enemy.assetId];
            if (enemyAsset) {
                const isColliding = checkPixelCollision(
                    playerAsset,
                    { x: player.x, y: player.y, animationState: player.animationState, animationFrame: player.animationFrame, facingDirection: player.facingDirection },
                    enemyAsset,
                    { x: enemy.x, y: enemy.y, facingDirection: enemy.direction }
                );

                if (isColliding) {
                    // Check if player is landing on TOP of the enemy (Bounce Mechanic)
                    // More forgiving logic: check if player is generally coming from above
                    const playerCenterY = player.y + player.height / 2;
                    const enemyCenterY = enemy.y + TILE_SIZE / 2;
                    const isMovingDown = player.vy > 0;

                    // Player is "above" if their center is higher than enemy's center
                    // OR if moving downward (to catch fast falls that penetrate deep)
                    const isComingFromAbove = playerCenterY <= enemyCenterY;

                    if (isMovingDown && isComingFromAbove) {
                        // Bounce off the top of the slime
                        player.vy = -3.5;
                        player.y = enemy.y - player.height;
                        playJumpSound();
                    } else {
                        // Hit the side or bottom - take damage
                        isCurrentlyTouchingHazard = true;
                        if (!player.isSpikeImmune && !player.isInvincible && player.dying <= 0 && !player.isDead) {
                            player.dying = 30; player.vy = -2; playDeathSound();
                        }
                    }
                }
            }
        }

        for (const puddle of puddleStatesRef.current) {
            let rotation = 0;
            switch (puddle.side) {
                case 'RIGHT': rotation = 90; break;
                case 'BOTTOM': rotation = 180; break;
                case 'LEFT': rotation = 270; break;
            }
            // Don't rotate if on ladder or falling/climbing/dripping/landing animation state
            if (puddle.side === 'LADDER' || puddle.animationState === 'CLIMBING' || puddle.animationState === 'FALLING' || puddle.animationState === 'DRIPPING' || puddle.animationState === 'LANDING') rotation = 0;

            checkEnemyCollision(puddle.x, puddle.y, puddle.assetId, { rotation });
        }

        // Handle spike immunity cooldown
        if (player.isSpikeImmune) {
            if (player.wasTouchingHazard && !isCurrentlyTouchingHazard) {
                // Player just stopped touching hazard - start cooldown period (15 frames)
                player.spikeImmuneCooldown = 15;
            }

            // Decrement cooldown if active
            if (player.spikeImmuneCooldown > 0) {
                player.spikeImmuneCooldown--;
                // Remove immunity when cooldown expires
                if (player.spikeImmuneCooldown === 0) {
                    player.isSpikeImmune = false;
                    playPowerDownSound();
                }
            }

            // Reset cooldown if touching hazard again (to prevent premature wear-off)
            if (isCurrentlyTouchingHazard) {
                player.spikeImmuneCooldown = 0;
            }
        }
        player.wasTouchingHazard = isCurrentlyTouchingHazard;

        if (player.lastTeleporterId) {
            const lastTeleporter = memoizedTeleporters.find(p => p.id === player.lastTeleporterId);
            if (lastTeleporter) {
                if (!(player.x < lastTeleporter.x + TILE_SIZE && player.x + player.width > lastTeleporter.x && player.y < lastTeleporter.y + TILE_SIZE && player.y + player.height > lastTeleporter.y)) {
                    player.lastTeleporterId = null;
                }
            } else { player.lastTeleporterId = null; }
        }

        const playerCenterX = player.x + player.width / 2;
        const playerCenterY = player.y + player.height / 2;
        const overlappingTeleporter = nearbyInteractiveAssets.find(p => {
            if (assets[p.assetId]?.type !== 'TELEPORTER') return false;
            const teleporterCenterX = p.x + TILE_SIZE / 2;
            const teleporterCenterY = p.y + TILE_SIZE / 2;
            return Math.abs(playerCenterX - teleporterCenterX) <= 3 && Math.abs(playerCenterY - teleporterCenterY) <= 3;
        });

        if (overlappingTeleporter && overlappingTeleporter.teleporterPairId !== undefined && overlappingTeleporter.id !== player.lastTeleporterId) {
            const dest = memoizedTeleporters.find(p => p.id !== overlappingTeleporter.id && p.teleporterPairId === overlappingTeleporter.teleporterPairId);
            if (dest) {
                // Track Teleport History
                teleporterHistoryRef.current.push({
                    id: overlappingTeleporter.id,
                    exitId: dest.id,
                    entryTime: Date.now()
                });

                player.x = dest.x; player.y = dest.y; player.vx = 0; player.vy = 0;
                player.lastTeleporterId = dest.id; playTeleportSound();
            }
        }

        if (collectedAssetIds.size > 0) setLocalLevelData(prev => prev.filter(p => !collectedAssetIds.has(p.id)));
        if (player.y + player.height > GAME_HEIGHT) { player.y = GAME_HEIGHT - player.height; player.vy = 0; player.onGround = true; }
        if (player.x < 0) { player.x = 0; player.vx = 0; }
        if (player.x + player.width > GAME_WIDTH) { player.x = GAME_WIDTH - player.width; player.vx = 0; }

        const oldState = player.animationState;
        let newState: PlayerAnimationState = 'IDLE';
        if (player.isClimbing) newState = 'CLIMBING'; else if (!player.onGround) newState = 'JUMPING'; else if (Math.abs(player.vx) > 0.1) newState = 'WALKING';
        if (newState !== oldState) { player.animationState = newState; player.animationFrame = 0; }
        const anims = playerAsset.animations;
        const playerFps = playerAsset.animationFps || 10;
        const playerFrameSkip = playerFps > 0 ? Math.round(60 / playerFps) : 0;
        if (playerFrameSkip > 0 && gameLoopFrameCount.current % playerFrameSkip === 0) {
            let shouldAdvance = false;
            switch (player.animationState) {
                case 'WALKING': if (anims?.WALKING && anims.WALKING.length > 1) shouldAdvance = true; break;
                case 'CLIMBING': if (anims?.CLIMBING && anims.CLIMBING.length > 1 && Math.abs(player.vy) > 0.1) shouldAdvance = true; break;
                case 'JUMPING': if (anims?.JUMPING && anims.JUMPING.length > 1) shouldAdvance = true; break;
            }
            if (shouldAdvance) player.animationFrame++;
        }

        if (!wasOnGroundRef.current && player.onGround && !wasClimbingRef.current && player.justDismountedCooldown <= 0) {
            // Only play landing sound if fell more than 3 pixels
            const fallDistance = player.y - player.fallStartY;
            if (fallDistance > 3) {
                playLandSound();
            }
        }
        wasOnGroundRef.current = player.onGround; wasClimbingRef.current = player.isClimbing;
        prevInput.current = { ...input }; // Update input history for next frame
    }, [assets, playerAsset, physics, input, resetPlayer, spatialGrid, memoizedTeleporters, setLocalLevelData, onLevelComplete, isLastLevel, gameState, ladderCoords, localLevelData, fileExplorerMode]);

    const gameLoop = useCallback((timestamp: number) => {
        if (mode !== 'PLAY') return;

        if (lastFrameTime.current === 0) lastFrameTime.current = timestamp;
        let deltaTime = timestamp - lastFrameTime.current;
        lastFrameTime.current = timestamp;
        if (deltaTime > MAX_DELTA_TIME) deltaTime = MAX_DELTA_TIME;

        accumulator.current += deltaTime * physics.gameSpeed; // Apply global speed reduction

        const maxUpdates = 10;
        let updates = 0;
        while (accumulator.current >= TIME_STEP && updates < maxUpdates) {
            updatePhysics();
            accumulator.current -= TIME_STEP;
            updates++;
        }
        if (accumulator.current > TIME_STEP * 2) accumulator.current = 0;

        renderGame();
        animationFrameId.current = requestAnimationFrame(gameLoop);
    }, [mode, updatePhysics, renderGame]);

    useEffect(() => {
        initAudio();
        if (mode === 'PLAY') {
            if (prevMode.current === 'EDIT') { resetPlayer(); lastFrameTime.current = 0; accumulator.current = 0; }
            animationFrameId.current = requestAnimationFrame(gameLoop);
        } else { renderGame(); }
        prevMode.current = mode;
        return () => { if (animationFrameId.current) cancelAnimationFrame(animationFrameId.current); };
    }, [mode, gameLoop, resetPlayer, renderGame, level]);

    const handleEditorKeyboardInput = useCallback(() => {
        if (mode !== 'EDIT' || (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement)) return;
        let dx = 0, dy = 0;
        if (input.left) dx = -TILE_SIZE; if (input.right) dx = TILE_SIZE;
        if (input.up) dy = -TILE_SIZE; if (input.down) dy = TILE_SIZE;
        if (dx !== 0 || dy !== 0) {
            setEditSquarePos(prev => {
                const newX = Math.max(0, Math.min(GAME_WIDTH - TILE_SIZE, prev.x + dx));
                const newY = Math.max(0, Math.min(GAME_HEIGHT - TILE_SIZE, prev.y + dy));
                if (input.space || input.backspace) {
                    if (!keyboardStrokeRef.current) keyboardStrokeRef.current = [];
                    const assetId = input.space ? selectedAssetId : null;
                    if (assetId !== 'player') { keyboardStrokeRef.current.push({ x: newX, y: newY, assetId }); }
                }
                return { x: newX, y: newY };
            });
        }
        if (!input.space && !input.backspace) {
            if (keyboardStrokeRef.current) { commitAction(keyboardStrokeRef.current); keyboardStrokeRef.current = null; }
        }
        renderGame();
    }, [mode, input, selectedAssetId, commitAction, renderGame]);

    const isSolidTile = useCallback((x: number, y: number) => {
        return level.levelData.some(p => {
            if (p.x !== x || p.y !== y) return false;
            const type = assets[p.assetId]?.type;
            return type === 'PLATFORM' || type === 'DOOR';
        });
    }, [level.levelData, assets]);

    const canPlaceAsset = useCallback((x: number, y: number, assetId: string) => {
        // Allow placing assets anywhere - overwriting is now permitted
        return true;
    }, []);

    useEffect(() => {
        const handleSingleKeyPress = (e: KeyboardEvent) => {
            if (mode !== 'EDIT' || e.repeat || (document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement)) return;
            if (e.code === 'Space') {
                if (!keyboardStrokeRef.current) {
                    if (selectedAssetId === 'player') {
                        if (!isSolidTile(editSquarePos.x, editSquarePos.y)) {
                            onPlayerStartChange(editSquarePos.x, editSquarePos.y);
                        }
                    }
                    else {
                        // Check if placement is valid (empty tile or ladder tile)
                        if (canPlaceAsset(editSquarePos.x, editSquarePos.y, selectedAssetId)) {
                            // Include rotation for puddles
                            const isPuddle = selectedAssetId && assets[selectedAssetId]?.type === 'PUDDLE';
                            commitAction([{
                                x: editSquarePos.x,
                                y: editSquarePos.y,
                                assetId: selectedAssetId,
                                rotation: isPuddle ? puddleRotation : undefined
                            }]);
                        }
                    }
                }
            } else if (e.code === 'Backspace' || e.code === 'Delete') {
                if (!keyboardStrokeRef.current) commitAction([{ x: editSquarePos.x, y: editSquarePos.y, assetId: null }]);
            } else if (e.key.toLowerCase() === 'r') {
                // Cycle puddle rotation: 0 -> 90 -> 180 -> 270 -> 0
                setPuddleRotation(prev => (prev + 90) % 360);
            }
        };
        window.addEventListener('keydown', handleSingleKeyPress);
        return () => window.removeEventListener('keydown', handleSingleKeyPress);
    }, [mode, selectedAssetId, editSquarePos, onPlayerStartChange, commitAction, isSolidTile, canPlaceAsset, assets, puddleRotation]);

    // Helper function to check if current folder or file is in a protected folder
    const isInProtectedFolder = useCallback((folderId: string | null): boolean => {
        if (!dbData) return false;
        const folders = dbData.folders || [];

        // Check current folder
        if (folderId) {
            const folder = folders.find((f: any) => f.id === folderId);
            if (folder?.isProtected) return true;
        }

        return false;
    }, [dbData]);

    // Helper function to prompt for password
    const promptForPassword = useCallback((action: () => Promise<void>) => {
        setExplorerState(prev => ({
            ...prev,
            passwordPrompt: true,
            passwordInput: "",
            pendingAction: action
        }));
    }, []);

    // Helper function to verify password
    const verifyPassword = useCallback(async (inputPassword: string): Promise<boolean> => {
        try {
            const hash = await hashPassword(inputPassword);
            return hash === PROTECTED_FOLDER_PASSWORD_HASH;
        } catch (err) {
            console.error('Password hash failed:', err);
            return false;
        }
    }, []);

    // Helper function to save spritesheet to InstantDB with PNG
    const saveSpritesheet = useCallback(async (fileName: string, folderId: string | null) => {
        try {
            // Generate the PNG spritesheet
            const { blob: pngBlob, metadata } = generateSpritesheetPNG(assets, palette);

            // Create unique path for the PNG file
            const spritesheetId = id();
            const pngPath = `spritesheets/${spritesheetId}.png`;

            // Upload PNG to InstantDB storage
            const pngFile = new File([pngBlob], `${fileName}.png`, { type: 'image/png' });
            await db.storage.uploadFile(pngPath, pngFile);

            // Save spritesheet metadata to database (include JSON for quick access)
            const jsonData = JSON.stringify(assets);
            console.log('Saving spritesheet:', { spritesheetId, fileName, folderId, pngPath });

            const txResult = await db.transact(
                db.tx.spritesheets[spritesheetId].update({
                    name: fileName,
                    folderId: folderId || undefined,
                    createdAt: Date.now(),
                    pngPath: pngPath,
                    assetsJson: jsonData,
                })
            );
            console.log('Transaction result:', txResult);

            return true;
        } catch (err) {
            console.error('Failed to save spritesheet:', err);
            return false;
        }
    }, [assets, palette]);

    // Helper function to update existing spritesheet
    const updateSpritesheet = useCallback(async (spritesheetId: string) => {
        try {
            // Generate the PNG spritesheet
            const { blob: pngBlob, metadata } = generateSpritesheetPNG(assets, palette);

            // Create unique path for the PNG file (overwrite existing)
            const pngPath = `spritesheets/${spritesheetId}.png`;

            // Upload PNG to InstantDB storage (overwrites existing)
            const pngFile = new File([pngBlob], `spritesheet.png`, { type: 'image/png' });
            await db.storage.uploadFile(pngPath, pngFile);

            // Update spritesheet metadata
            const jsonData = JSON.stringify(assets);
            await db.transact(
                db.tx.spritesheets[spritesheetId].update({
                    assetsJson: jsonData,
                    pngPath: pngPath,
                })
            );

            return true;
        } catch (err) {
            console.error('Failed to update spritesheet:', err);
            return false;
        }
    }, [assets, palette]);

    // Helper function to save a world
    const saveWorld = useCallback(async (fileName: string, folderId: string | null, levels: Level[]) => {
        try {
            // Generate the world text file
            const worldTextContent = generateWorldTextFile(levels, physics, theme, palette, assets);

            // Generate the spritesheet PNG
            const { blob: pngBlob } = generateSpritesheetPNG(assets, palette);

            // Create unique ID for world
            const worldId = id();

            // Upload world text file with flat path structure
            const textPath = `worlds/${worldId}-levels.txt`;
            const textFile = new File([worldTextContent], `levels.txt`, { type: 'text/plain' });
            console.log('Saving world text file at:', textPath);
            const textResult = await db.storage.uploadFile(textPath, textFile);
            console.log('Text file upload result:', textResult);

            // Upload spritesheet PNG with flat path structure
            const pngPath = `worlds/${worldId}-spritesheet.png`;
            const pngFile = new File([pngBlob], `spritesheet.png`, { type: 'image/png' });
            console.log('Saving world PNG file at:', pngPath);
            const pngResult = await db.storage.uploadFile(pngPath, pngFile);
            console.log('PNG file upload result:', pngResult);

            // Save world metadata to database
            const metadata = { assetsJson: JSON.stringify(assets) };
            const metadataJson = JSON.stringify(metadata);

            // Use the actual paths - InstantDB will construct the public URLs
            console.log('Saving world metadata with ID:', worldId);
            await db.transact(
                db.tx.worlds[worldId].update({
                    name: fileName,
                    folderId: folderId || undefined,
                    createdAt: Date.now(),
                    levelsTextPath: textPath,
                    spritesheetPngPath: pngPath,
                    spritesheetMetadata: metadataJson,
                })
            );

            console.log('World saved successfully');
            return true;
        } catch (err) {
            console.error('Failed to save world:', err);
            return false;
        }
    }, [physics, theme, palette, assets]);

    // Helper function to update existing world
    const updateWorld = useCallback(async (worldId: string, levels: Level[]) => {
        try {
            // Generate the world text file
            const worldTextContent = generateWorldTextFile(levels, physics, theme, palette, assets);

            // Generate the spritesheet PNG
            const { blob: pngBlob } = generateSpritesheetPNG(assets, palette);

            // Upload world text file (flat path structure for proper overwriting)
            const textPath = `worlds/${worldId}-levels.txt`;
            const textFile = new File([worldTextContent], `levels.txt`, { type: 'text/plain' });
            console.log('Updating world text file at:', textPath);
            await db.storage.uploadFile(textPath, textFile);

            // Upload spritesheet PNG (flat path structure for proper overwriting)
            const pngPath = `worlds/${worldId}-spritesheet.png`;
            const pngFile = new File([pngBlob], `spritesheet.png`, { type: 'image/png' });
            console.log('Updating world PNG file at:', pngPath);
            await db.storage.uploadFile(pngPath, pngFile);

            // Update world metadata
            const metadata = { assetsJson: JSON.stringify(assets) };
            const metadataJson = JSON.stringify(metadata);

            console.log('Updating world metadata for ID:', worldId);
            await db.transact(
                db.tx.worlds[worldId].update({
                    levelsTextPath: textPath,
                    spritesheetPngPath: pngPath,
                    spritesheetMetadata: metadataJson,
                })
            );

            console.log('World updated successfully');
            return true;
        } catch (err) {
            console.error('Failed to update world:', err);
            return false;
        }
    }, [physics, theme, palette, assets]);

    // Helper function to load a world
    const loadWorld = useCallback(async (item: RetroFileItem) => {
        try {
            console.log('Loading world item:', item);

            if (!item.levelsTextPath || !item.spritesheetMetadata) {
                console.error('Invalid world item - missing paths:', item);
                return false;
            }

            // Parse the saved assets from spritesheetMetadata
            let savedAssets = assets;
            try {
                const metadata = JSON.parse(item.spritesheetMetadata);
                if (metadata.assetsJson) {
                    savedAssets = JSON.parse(metadata.assetsJson);
                    console.log('Loaded saved assets from metadata');
                }
            } catch (err) {
                console.warn('Could not parse saved assets, using current assets:', err);
            }

            // Query the $files entity to get the public URL for the levels.txt file
            console.log('Querying for file URL with path:', item.levelsTextPath);

            // Use db's query API to get the file URL from $files entity
            try {
                // Get all files and find the matching one
                const fileData = await db.queryOnce({
                    '$files': {}
                });

                console.log('File query result:', fileData);
                console.log('fileData.data:', fileData.data);
                console.log('fileData.data?.$files:', fileData.data?.$files);

                // Access files from the correct location (wrapped in data property)
                const filesArray = fileData.data?.$files || fileData.$files;
                console.log('Files array:', filesArray);

                // Find the file with matching path
                const matchingFile = filesArray?.find((f: any) => f.path === item.levelsTextPath);

                if (matchingFile && matchingFile.url) {
                    const fileUrl = matchingFile.url;
                    console.log('Got file URL:', fileUrl);

                    const response = await fetch(fileUrl);
                    console.log('Fetch response status:', response.status, response.ok);

                    if (!response.ok) throw new Error(`Failed to download world file: ${response.status} ${response.statusText}`);
                    const textContent = await response.text();
                    console.log('Downloaded text content length:', textContent.length);

                    // Parse the world file with saved assets
                    const worldData = parseWorldTextFile(textContent, savedAssets);
                    console.log('Parsed world data:', worldData);

                    if (!worldData) {
                        console.error('Failed to parse world file');
                        return false;
                    }

                    // Call the load world callback
                    if (onLoadWorld) {
                        console.log('Calling onLoadWorld with:', worldData);
                        onLoadWorld({
                            levels: worldData.levels,
                            assets: savedAssets,
                            physics: worldData.physics,
                            theme: worldData.theme,
                            palette: worldData.palette,
                        });
                    }

                    return true;
                } else {
                    console.error('File not found in $files entity');
                    return false;
                }
            } catch (err) {
                console.error('Error querying file from InstantDB:', err);
                return false;
            }
        } catch (err) {
            console.error('Failed to load world:', err);
            return false;
        }
    }, [assets]);

    // --- Retro File Explorer Event Handling ---
    useEffect(() => {
        if (!fileExplorerMode) return;

        const handleExplorerKeyDown = async (e: KeyboardEvent) => {
            const { isCreatingFolder, isCreatingFile, newFolderName, newFileName, currentFolderId, confirmAction, passwordPrompt, passwordInput, pendingAction } = explorerState;

            // Handle password input
            if (passwordPrompt) {
                e.stopPropagation();
                if (e.key === "Enter") {
                    // Verify password
                    const isValid = await verifyPassword(passwordInput);
                    if (isValid && pendingAction) {
                        // Execute pending action
                        await pendingAction();
                        setExplorerState(prev => ({ ...prev, passwordPrompt: false, passwordInput: "", pendingAction: null }));
                    } else {
                        // Wrong password
                        playRetroErrorSound();
                        setExplorerState(prev => ({ ...prev, message: "WRONG PASSWORD", passwordPrompt: false, passwordInput: "", pendingAction: null }));
                    }
                } else if (e.key === "Escape") {
                    setExplorerState(prev => ({ ...prev, passwordPrompt: false, passwordInput: "", pendingAction: null, confirmAction: null }));
                } else if (e.key === "Backspace") {
                    setExplorerState(prev => ({ ...prev, passwordInput: prev.passwordInput.slice(0, -1) }));
                } else if (e.key.length === 1) {
                    setExplorerState(prev => ({ ...prev, passwordInput: prev.passwordInput + e.key }));
                }
                return;
            }

            if (confirmAction) {
                if (e.key === "Enter" || e.key === "y" || e.key === "Y") {
                    // Confirm Overwrite
                    if (confirmAction === 'OVERWRITE') {
                        const selectedItem = explorerItems[explorerState.selectedIndex!];
                        console.log('OVERWRITE confirmed for item:', selectedItem);
                        console.log('Item type:', selectedItem.type);

                        // Check if file is in protected folder
                        const isProtected = isInProtectedFolder(selectedItem.parentId || null);
                        if (isProtected) {
                            // Clear confirmation dialog before showing password prompt
                            setExplorerState(prev => ({ ...prev, confirmAction: null }));
                            // Prompt for password
                            promptForPassword(async () => {
                                console.log('Updating after password confirmation, type:', selectedItem.type);
                                if (selectedItem.type === 'world') {
                                    console.log('Calling updateWorld with ID:', selectedItem.id);
                                    await updateWorld(selectedItem.id, levels);
                                } else {
                                    console.log('Calling updateSpritesheet with ID:', selectedItem.id);
                                    await updateSpritesheet(selectedItem.id);
                                }
                                playRetroPromptSound();
                                setTimeout(() => onCloseExplorer(), 500);
                            });
                        } else {
                            // Update existing spritesheet or world in InstantDB
                            console.log('Updating without password, type:', selectedItem.type);
                            if (selectedItem.type === 'world') {
                                console.log('Calling updateWorld with ID:', selectedItem.id);
                                await updateWorld(selectedItem.id, levels);
                            } else {
                                console.log('Calling updateSpritesheet with ID:', selectedItem.id);
                                await updateSpritesheet(selectedItem.id);
                            }
                            playRetroPromptSound();
                            setExplorerState(prev => ({ ...prev, confirmAction: null }));
                            setTimeout(() => onCloseExplorer(), 500);
                        }
                    } else if (confirmAction === 'DELETE') {
                        playRetroClickSound();
                        const items = explorerItems;
                        if (explorerState.selectedIndex !== null) {
                            const item = items[explorerState.selectedIndex];
                            if (item) {
                                // Check if file/folder is protected
                                const isProtected = item.type === 'folder'
                                    ? (item as any).isProtected
                                    : isInProtectedFolder(item.parentId || null);

                                if (isProtected) {
                                    // Prompt for password
                                    promptForPassword(async () => {
                                        // Delete from InstantDB
                                        if (item.type === 'folder') {
                                            await db.transact(db.tx.folders[item.id].delete());
                                        } else if (item.type === 'world') {
                                            // Delete world and its files
                                            if (item.levelsTextPath) {
                                                try {
                                                    await db.storage.delete(item.levelsTextPath);
                                                } catch (err) {
                                                    console.error('Failed to delete levels.txt:', err);
                                                }
                                            }
                                            if (item.spritesheetPngPath) {
                                                try {
                                                    await db.storage.delete(item.spritesheetPngPath);
                                                } catch (err) {
                                                    console.error('Failed to delete spritesheet.png:', err);
                                                }
                                            }
                                            await db.transact(db.tx.worlds[item.id].delete());
                                        } else {
                                            // Delete spritesheet and its PNG file
                                            if (item.pngUrl) {
                                                try {
                                                    await db.storage.delete(item.pngUrl);
                                                } catch (err) {
                                                    console.error('Failed to delete PNG:', err);
                                                }
                                            }
                                            await db.transact(db.tx.spritesheets[item.id].delete());
                                        }
                                        setExplorerState(prev => ({ ...prev, selectedIndex: null, confirmAction: null }));
                                    });
                                } else {
                                    // Delete from InstantDB
                                    if (item.type === 'folder') {
                                        await db.transact(db.tx.folders[item.id].delete());
                                    } else if (item.type === 'world') {
                                        // Delete world and its files
                                        if (item.levelsTextPath) {
                                            try {
                                                await db.storage.delete(item.levelsTextPath);
                                            } catch (err) {
                                                console.error('Failed to delete levels.txt:', err);
                                            }
                                        }
                                        if (item.spritesheetPngPath) {
                                            try {
                                                await db.storage.delete(item.spritesheetPngPath);
                                            } catch (err) {
                                                console.error('Failed to delete spritesheet.png:', err);
                                            }
                                        }
                                        await db.transact(db.tx.worlds[item.id].delete());
                                    } else {
                                        // Delete spritesheet and its PNG file
                                        if (item.pngUrl) {
                                            try {
                                                await db.storage.delete(item.pngUrl);
                                            } catch (err) {
                                                console.error('Failed to delete PNG:', err);
                                            }
                                        }
                                        await db.transact(db.tx.spritesheets[item.id].delete());
                                    }
                                    setExplorerState(prev => ({ ...prev, selectedIndex: null, confirmAction: null }));
                                }
                            }
                        }
                    }
                } else if (e.key === "Escape" || e.key === "n" || e.key === "N") {
                    setExplorerState(prev => ({ ...prev, confirmAction: null }));
                }
                e.stopPropagation();
                return;
            }

            if (!isCreatingFolder && !isCreatingFile) return;

            e.stopPropagation(); // Stop game inputs

            if (e.key === "Enter") {
                if (isCreatingFolder && newFolderName.trim()) {
                    pressedButtonRef.current = { name: "FOLDER", pressTime: Date.now() };
                    const folderName = newFolderName.trim();
                    const existing = explorerItems.find(i => i.name === folderName && i.type === 'folder');
                    if (!existing) {
                        // Create folder in InstantDB
                        const folderId = id();
                        await db.transact(
                            db.tx.folders[folderId].update({
                                name: folderName,
                                parentId: currentFolderId || undefined,
                                createdAt: Date.now(),
                            })
                        );
                    }
                    setExplorerState(prev => ({ ...prev, isCreatingFolder: false, newFolderName: "" }));
                } else if (isCreatingFile) {
                    pressedButtonRef.current = { name: "SAVE", pressTime: Date.now() };
                    // Allow empty name to trigger auto-naming, or trimmed name
                    let fileName = newFileName.trim();

                    if (!fileName) {
                        // Auto Name
                        let baseName = fileExplorerMode === 'SAVE_WORLD' ? "World " : "Spritesheet ";
                        let counter = 1;
                        while (explorerItems.some(i => i.name === `${baseName}${counter}`)) {
                            counter++;
                        }
                        fileName = `${baseName}${counter}`;
                    }

                    playRetroPromptSound();

                    // Save to InstantDB
                    if (fileExplorerMode === 'SAVE_WORLD') {
                        await saveWorld(fileName, currentFolderId, levels);
                    } else {
                        await saveSpritesheet(fileName, currentFolderId);
                    }

                    // Set Creating false immediately to update UI to 'saved' state
                    setExplorerState(prev => ({ ...prev, isCreatingFile: false, newFileName: "" }));

                    // Close after 0.5s delay
                    setTimeout(() => {
                        onCloseExplorer();
                    }, 500);
                }
            } else if (e.key === "Escape") {
                setExplorerState(prev => ({ ...prev, isCreatingFolder: false, isCreatingFile: false, newFolderName: "", newFileName: "" }));
            } else if (e.key === "Backspace") {
                setExplorerState(prev => {
                    if (prev.isCreatingFolder) return { ...prev, newFolderName: prev.newFolderName.slice(0, -1) };
                    if (prev.isCreatingFile) return { ...prev, newFileName: prev.newFileName.slice(0, -1) };
                    return prev;
                });
            } else if (e.key.length === 1) {
                const maxLen = 12;
                setExplorerState(prev => {
                    if (prev.isCreatingFolder && prev.newFolderName.length < maxLen && /^[a-zA-Z0-9._-]$/.test(e.key)) {
                        return { ...prev, newFolderName: prev.newFolderName + e.key };
                    } else if (prev.isCreatingFile && prev.newFileName.length < maxLen && /^[a-zA-Z0-9._-]$/.test(e.key)) {
                        return { ...prev, newFileName: prev.newFileName + e.key };
                    }
                    return prev;
                });
            }
        };

        const handleWheel = (e: WheelEvent) => {
            setExplorerState(prev => {
                const items = explorerItems;
                const visibleItems = Math.floor((EXP_HEIGHT - TITLE_BAR_HEIGHT - BUTTON_HEIGHT - 3) / ITEM_HEIGHT);
                const maxScroll = Math.max(0, items.length - visibleItems);
                return { ...prev, scrollOffset: Math.max(0, Math.min(maxScroll, prev.scrollOffset + Math.sign(e.deltaY))) };
            });
        };

        window.addEventListener('keydown', handleExplorerKeyDown, { capture: true });
        window.addEventListener('wheel', handleWheel, { passive: true });
        return () => {
            window.removeEventListener('keydown', handleExplorerKeyDown, { capture: true });
            window.removeEventListener('wheel', handleWheel);
        };
    }, [fileExplorerMode, explorerState, explorerItems, assets, onCloseExplorer, saveSpritesheet, updateSpritesheet, palette, saveWorld, updateWorld, levels, loadWorld]);


    useEffect(() => {
        const canvas = canvasRef.current;
        const container = containerRef.current;
        if (!canvas || !container) return;
        const crtEffectDiv = canvas.parentElement as HTMLDivElement | null;
        if (!crtEffectDiv) return;
        canvas.style.cursor = 'crosshair';
        const observer = new ResizeObserver(() => {
            if (!container) return;
            const { width, height } = container.getBoundingClientRect();
            const scale = Math.min(width / GAME_WIDTH, height / GAME_HEIGHT);
            crtEffectDiv.style.width = `${GAME_WIDTH * scale}px`;
            crtEffectDiv.style.height = `${GAME_HEIGHT * scale}px`;
        });
        observer.observe(container);
        return () => { if (container) observer.unobserve(container); };
    }, []);

    const getMouseCoords = useCallback((e: MouseEvent<HTMLCanvasElement>): { x: number; y: number } | null => {
        const canvas = canvasRef.current; if (!canvas) return null;
        const rect = canvas.getBoundingClientRect();
        const scaleX = canvas.width / rect.width, scaleY = canvas.height / rect.height;
        return { x: (e.clientX - rect.left) * scaleX, y: (e.clientY - rect.top) * scaleY };
    }, []);

    const handleMouseMove = useCallback((e: MouseEvent<HTMLCanvasElement>) => {
        const coords = getMouseCoords(e); if (!coords) return;
        if (fileExplorerMode) {
            // Just update mouse pos for cursor rendering in explorer
            setMousePos(coords);
            if (canvasRef.current && canvasRef.current.style.cursor !== 'none') {
                canvasRef.current.style.cursor = 'none';
            }
            renderFileExplorer(canvasRef.current!.getContext('2d')!);
            return;
        }

        if (mode !== 'EDIT') return;
        const canvas = canvasRef.current; if (!canvas) return;

        setMousePos(coords);
        const gridX = Math.floor(coords.x / TILE_SIZE) * TILE_SIZE, gridY = Math.floor(coords.y / TILE_SIZE) * TILE_SIZE;
        setEditSquarePos({ x: gridX, y: gridY });

        // Check if we should enter drag mode for a movable asset
        if (mouseDownInfo.current && !dragState) {
            const dx = coords.x - mouseDownInfo.current.x;
            const dy = coords.y - mouseDownInfo.current.y;
            const distance = Math.sqrt(dx * dx + dy * dy);
            const elapsed = Date.now() - mouseDownInfo.current.time;

            // Enter drag mode if mouse moved > 3 pixels OR held for > 150ms
            if (distance > 3 || elapsed > 150) {
                const asset = mouseDownInfo.current.asset;
                if (asset) {
                    editorActionState.current = 'movingAsset';
                    setDragState({
                        asset: asset,
                        isPlayer: false,
                        offsetX: mouseDownInfo.current.x - asset.x,
                        offsetY: mouseDownInfo.current.y - asset.y
                    });
                }
                mouseDownInfo.current = null;
            }
        }

        if (!dragState) {
            const isOverPlayer = gridX === level.playerStartPos.x && gridY === level.playerStartPos.y;
            const assetAtMouse = level.levelData.find(p => p.x === gridX && p.y === gridY);
            const baseAsset = assetAtMouse ? assets[assetAtMouse.assetId] : undefined;
            const isMovable = isAssetMovable(baseAsset);
            canvas.style.cursor = (isMovable || isOverPlayer) ? 'pointer' : 'crosshair';
        }
        if (editorActionState.current === 'drawing' || editorActionState.current === 'erasing') {
            const coordKey = `${gridX},${gridY}`;
            if (affectedCoordsInAction.current.has(coordKey)) return;
            affectedCoordsInAction.current.add(coordKey);
            setLevelDuringAction(current => {
                if (!current) return null; const newLevel = [...current];
                const idx = newLevel.findIndex(p => p.x === gridX && p.y === gridY);
                if (editorActionState.current === 'drawing') {
                    if (selectedAssetId === 'player') return newLevel;
                    // Check if placement is valid (empty tile or ladder tile)
                    if (!canPlaceAsset(gridX, gridY, selectedAssetId)) return newLevel;
                    const isPuddle = assets[selectedAssetId]?.type === 'PUDDLE';
                    const newAsset: PlacedAsset = {
                        id: `${selectedAssetId}-${gridX}-${gridY}-${Math.random()}`,
                        assetId: selectedAssetId,
                        x: gridX,
                        y: gridY,
                        ...(isPuddle && { rotation: puddleRotation })
                    };
                    // Overwrite: remove all assets at this position and place new one
                    const filtered = newLevel.filter(p => p.x !== gridX || p.y !== gridY);
                    filtered.push(newAsset);
                    return filtered;
                } else if (idx !== -1) newLevel.splice(idx, 1);
                return newLevel;
            });
        }
        renderGame();
    }, [mode, getMouseCoords, selectedAssetId, renderGame, dragState, level.playerStartPos, level.levelData, assets, canPlaceAsset, fileExplorerMode, renderFileExplorer, puddleRotation]);

    const handleMouseDown = useCallback(async (e: MouseEvent<HTMLCanvasElement>) => {
        const coords = getMouseCoords(e); if (!coords) return;

        // Handle File Explorer Clicks
        if (fileExplorerMode) {
            const x = EXP_OFFSET_X;
            const y = EXP_OFFSET_Y;
            const { currentFolderId, isCreatingFolder, isCreatingFile, scrollOffset, message, confirmAction } = explorerState;

            // Inside Window Check
            if (coords.x >= x && coords.x <= x + EXP_WIDTH && coords.y >= y && coords.y <= y + EXP_HEIGHT) {

                // Password Dialog Overlay
                if (explorerState.passwordPrompt) {
                    const dialogW = 120, dialogH = 40;
                    const dialogX = x + Math.floor((EXP_WIDTH - dialogW) / 2);
                    const dialogY = y + Math.floor((EXP_HEIGHT - dialogH) / 2);
                    const okBtnW = 30;
                    const cancelBtnW = 40;
                    const gap = 10;
                    const totalBtnW = okBtnW + cancelBtnW + gap;
                    const startX = dialogX + Math.floor((dialogW - totalBtnW) / 2);

                    // OK Button
                    if (coords.y >= dialogY + 26 && coords.y < dialogY + 26 + BUTTON_HEIGHT && coords.x >= startX && coords.x < startX + okBtnW) {
                        const isValid = await verifyPassword(explorerState.passwordInput);
                        if (isValid && explorerState.pendingAction) {
                            await explorerState.pendingAction();
                            setExplorerState(prev => ({ ...prev, passwordPrompt: false, passwordInput: "", pendingAction: null }));
                        } else {
                            playRetroErrorSound();
                            setExplorerState(prev => ({ ...prev, message: "WRONG PASSWORD", passwordPrompt: false, passwordInput: "", pendingAction: null }));
                        }
                        return;
                    }
                    // CANCEL Button
                    else if (coords.y >= dialogY + 26 && coords.y < dialogY + 26 + BUTTON_HEIGHT && coords.x >= startX + okBtnW + gap && coords.x < startX + okBtnW + gap + cancelBtnW) {
                        playRetroClickSound();
                        setExplorerState(prev => ({ ...prev, passwordPrompt: false, passwordInput: "", pendingAction: null, confirmAction: null }));
                        return;
                    }

                    return; // Block other clicks
                }

                // Confirmation Dialog Overlay
                if (confirmAction) {
                    const dialogW = 120, dialogH = 40;
                    const dialogX = x + Math.floor((EXP_WIDTH - dialogW) / 2);
                    const dialogY = y + Math.floor((EXP_HEIGHT - dialogH) / 2);
                    const btnW = 30;
                    const gap = 10;
                    const totalBtnW = btnW * 2 + gap;
                    const startX = dialogX + Math.floor((dialogW - totalBtnW) / 2);

                    // YES
                    if (coords.y >= dialogY + 22 && coords.y < dialogY + 22 + BUTTON_HEIGHT && coords.x >= startX && coords.x < startX + btnW) {

                        // Perform Overwrite
                        if (confirmAction === 'OVERWRITE') {
                            const selectedItem = explorerItems[explorerState.selectedIndex!];
                            console.log('OVERWRITE confirmed (mouse) for item:', selectedItem);
                            console.log('Item type:', selectedItem.type);

                            // Check if file is in protected folder
                            const isProtected = isInProtectedFolder(selectedItem.parentId || null);
                            if (isProtected) {
                                // Clear confirmation dialog before showing password prompt
                                setExplorerState(prev => ({ ...prev, confirmAction: null }));
                                // Prompt for password
                                promptForPassword(async () => {
                                    console.log('Updating after password confirmation (mouse), type:', selectedItem.type);
                                    if (selectedItem.type === 'world') {
                                        console.log('Calling updateWorld with ID:', selectedItem.id);
                                        await updateWorld(selectedItem.id, levels);
                                    } else {
                                        console.log('Calling updateSpritesheet with ID:', selectedItem.id);
                                        await updateSpritesheet(selectedItem.id);
                                    }
                                    playRetroPromptSound();
                                    setTimeout(() => onCloseExplorer(), 500);
                                });
                            } else {
                                // Update world or spritesheet in InstantDB
                                console.log('Updating without password (mouse), type:', selectedItem.type);
                                if (selectedItem.type === 'world') {
                                    console.log('Calling updateWorld with ID:', selectedItem.id);
                                    await updateWorld(selectedItem.id, levels);
                                } else {
                                    console.log('Calling updateSpritesheet with ID:', selectedItem.id);
                                    await updateSpritesheet(selectedItem.id);
                                }
                                playRetroPromptSound();
                                setExplorerState(prev => ({ ...prev, confirmAction: null }));
                                setTimeout(() => onCloseExplorer(), 500);
                            }
                        } else if (confirmAction === 'DELETE') {
                            playRetroClickSound();
                            const items = explorerItems;
                            if (explorerState.selectedIndex !== null) {
                                const item = items[explorerState.selectedIndex];
                                if (item) {
                                    // Check if file/folder is protected
                                    const isProtected = item.type === 'folder'
                                        ? (item as any).isProtected
                                        : isInProtectedFolder(item.parentId || null);

                                    if (isProtected) {
                                        // Prompt for password
                                        promptForPassword(async () => {
                                            // Delete from InstantDB
                                            if (item.type === 'folder') {
                                                await db.transact(db.tx.folders[item.id].delete());
                                            } else {
                                                // Delete spritesheet and its PNG
                                                if (item.pngUrl) {
                                                    try {
                                                        await db.storage.delete(item.pngUrl);
                                                    } catch (err) {
                                                        console.error('Failed to delete PNG:', err);
                                                    }
                                                }
                                                await db.transact(db.tx.spritesheets[item.id].delete());
                                            }
                                            setExplorerState(prev => ({ ...prev, selectedIndex: null, confirmAction: null }));
                                        });
                                    } else {
                                        // Delete from InstantDB
                                        if (item.type === 'folder') {
                                            await db.transact(db.tx.folders[item.id].delete());
                                        } else {
                                            // Delete spritesheet and its PNG
                                            if (item.pngUrl) {
                                                try {
                                                    await db.storage.delete(item.pngUrl);
                                                } catch (err) {
                                                    console.error('Failed to delete PNG:', err);
                                                }
                                            }
                                            await db.transact(db.tx.spritesheets[item.id].delete());
                                        }
                                        setExplorerState(prev => ({ ...prev, selectedIndex: null, confirmAction: null }));
                                    }
                                }
                            }
                        }
                    }
                    // NO
                    else if (coords.y >= dialogY + 22 && coords.y < dialogY + 22 + BUTTON_HEIGHT && coords.x >= startX + btnW + gap && coords.x < startX + btnW + gap + btnW) {
                        playRetroClickSound();
                        setExplorerState(prev => ({ ...prev, confirmAction: null }));
                    }

                    return; // Block other clicks
                }

                // Error Message Overlay
                if (message) {
                    const dialogW = 120, dialogH = 40;
                    const dialogX = x + Math.floor((EXP_WIDTH - dialogW) / 2);
                    const dialogY = y + Math.floor((EXP_HEIGHT - dialogH) / 2);

                    // OK Button
                    const btnX = dialogX + Math.floor((dialogW - 30) / 2);
                    if (coords.y >= dialogY + 22 && coords.y < dialogY + 22 + BUTTON_HEIGHT && coords.x >= btnX && coords.x < btnX + 30) {
                        playRetroClickSound();
                        setExplorerState(prev => ({ ...prev, message: null }));
                    }
                    return; // Block other clicks
                }

                // Close Button (X)
                // Shifted down 1px and right 1px: x range -10 to -1, y range +2 to +11
                if (coords.x >= x + EXP_WIDTH - 10 && coords.x <= x + EXP_WIDTH - 1 && coords.y >= y + 2 && coords.y <= y + 11) {
                    playRetroClickSound();
                    onCloseExplorer();
                    return;
                }

                const buttonY = y + EXP_HEIGHT - BUTTON_HEIGHT - 1;

                // Dynamic Button Slots
                const b1W = 68; // Reduced by 2px
                const b2W = 58; // Increased by 4px
                const b3W = 24;

                const b1X = x + 2;
                const b2X = b1X + b1W + 2;
                const b3X = b2X + b2W + 2;

                // Button 1: NEW FOLDER
                if (coords.y >= buttonY && coords.y < buttonY + BUTTON_HEIGHT && coords.x >= b1X && coords.x < b1X + b1W) {
                    if (!isCreatingFolder && !isCreatingFile) {
                        playRetroClickSound();
                        pressedButtonRef.current = { name: "FOLDER", pressTime: Date.now() };
                        setExplorerState(prev => ({ ...prev, isCreatingFolder: true, newFolderName: "" }));
                    }
                    return;
                }

                // Button 2: NEW SAVE / SAVE / LOAD / SAVE OVER
                if (coords.y >= buttonY && coords.y < buttonY + BUTTON_HEIGHT && coords.x >= b2X && coords.x < b2X + b2W) {
                    const btn2Name = (fileExplorerMode === 'LOAD_SPRITES' || fileExplorerMode === 'LOAD_WORLD') ? 'LOAD' : 'SAVE';
                    const isLoadDisabled = (fileExplorerMode === 'LOAD_SPRITES' || fileExplorerMode === 'LOAD_WORLD') &&
                        (explorerState.selectedIndex === null || !explorerItems[explorerState.selectedIndex] || (explorerItems[explorerState.selectedIndex].type !== 'file' && explorerItems[explorerState.selectedIndex].type !== 'world'));

                    if (isLoadDisabled) {
                        playRetroErrorSound();
                        return;
                    }

                    pressedButtonRef.current = { name: btn2Name, pressTime: Date.now() };

                    if (fileExplorerMode === 'SAVE_SPRITES' || fileExplorerMode === 'SAVE_WORLD') {
                        if (isCreatingFile) {
                            // "SAVE" clicked while typing name -> Commit Create
                            playRetroPromptSound();
                            let fileName = explorerState.newFileName.trim();
                            if (!fileName) {
                                let baseName = fileExplorerMode === 'SAVE_WORLD' ? "World " : "Spritesheet ";
                                let counter = 1;
                                while (explorerItems.some(i => i.name === `${baseName}${counter}`)) counter++;
                                fileName = `${baseName}${counter}`;
                            }

                            // Save to InstantDB
                            if (fileExplorerMode === 'SAVE_WORLD') {
                                await saveWorld(fileName, currentFolderId, levels);
                            } else {
                                await saveSpritesheet(fileName, currentFolderId);
                            }

                            setExplorerState(prev => ({ ...prev, isCreatingFile: false, newFileName: "" }));
                            setTimeout(() => { onCloseExplorer(); }, 500);

                        } else if (explorerState.selectedIndex !== null && (explorerItems[explorerState.selectedIndex].type === 'file' || explorerItems[explorerState.selectedIndex].type === 'world')) {
                            playRetroClickSound();
                            // "SAVE OVER" clicked -> Confirm
                            setExplorerState(prev => ({ ...prev, confirmAction: 'OVERWRITE' }));
                        } else if (!isCreatingFolder) {
                            // "NEW SAVE" clicked -> Start Create
                            if (currentFolderId === null) {
                                playRetroErrorSound();
                                setExplorerState(prev => ({ ...prev, message: "ROOT SAVE DENIED" }));
                            } else {
                                playRetroClickSound();
                                setExplorerState(prev => ({ ...prev, isCreatingFile: true, newFileName: "" }));
                            }
                        }
                    } else if (fileExplorerMode === 'LOAD_SPRITES' || fileExplorerMode === 'LOAD_WORLD') {
                        // LOAD Logic - Delay to show button pressed first
                        setTimeout(async () => {
                            if (!isCreatingFolder && !isCreatingFile) {
                                const items = explorerItems;
                                if (explorerState.selectedIndex !== null) {
                                    const item = items[explorerState.selectedIndex];
                                    if (item && item.type === 'file' && item.data) {
                                        // Load assets from InstantDB spritesheet JSON
                                        try {
                                            const loadedAssets = JSON.parse(item.data);
                                            onLoadAssets(loadedAssets);
                                            playRetroPromptSound();
                                            setTimeout(() => { onCloseExplorer(); }, 200);
                                        } catch (err) {
                                            console.error("Failed to load assets", err);
                                            playRetroErrorSound();
                                            setExplorerState(prev => ({ ...prev, message: "LOAD FAILED" }));
                                        }
                                    } else if (item && item.type === 'world') {
                                        // Load world
                                        try {
                                            const success = await loadWorld(item);
                                            if (success) {
                                                playRetroPromptSound();
                                                setTimeout(() => { onCloseExplorer(); }, 200);
                                            } else {
                                                playRetroErrorSound();
                                                setExplorerState(prev => ({ ...prev, message: "LOAD FAILED" }));
                                            }
                                        } catch (err) {
                                            console.error("Failed to load world", err);
                                            playRetroErrorSound();
                                            setExplorerState(prev => ({ ...prev, message: "LOAD FAILED" }));
                                        }
                                    }
                                }
                            }
                        }, 0); // setTimeout to allow render before loading
                    }
                    return;
                }

                // Button 3: DEL
                if (explorerState.selectedIndex !== null) {
                    if (coords.y >= buttonY && coords.y < buttonY + BUTTON_HEIGHT && coords.x >= b3X && coords.x < b3X + b3W) {
                        pressedButtonRef.current = { name: "DEL", pressTime: Date.now() };

                        const items = explorerItems;
                        const item = items[explorerState.selectedIndex];
                        if (item && item.name !== "..") {
                            if (item.type === 'folder') {
                                // Check if folder has children in InstantDB
                                const folders = dbData?.folders || [];
                                const spritesheets = dbData?.spritesheets || [];
                                const worlds = dbData?.worlds || [];
                                const hasChildFolders = folders.some((f: any) => f.parentId === item.id);
                                const hasChildFiles = spritesheets.some((s: any) => s.folderId === item.id);
                                const hasChildWorlds = worlds.some((w: any) => w.folderId === item.id);
                                if (hasChildFolders || hasChildFiles || hasChildWorlds) {
                                    playRetroErrorSound();
                                    setExplorerState(prev => ({ ...prev, message: "FOLDER NOT EMPTY" }));
                                    return;
                                }
                            }
                            playRetroPromptSound();
                            setExplorerState(prev => ({ ...prev, confirmAction: 'DELETE' }));
                        }
                        return;
                    }
                }

                // File List Selection
                const contentY = y + TITLE_BAR_HEIGHT + 1;
                const contentHeight = EXP_HEIGHT - TITLE_BAR_HEIGHT - BUTTON_HEIGHT - 3;
                const ITEM_START_Y = contentY + 2;
                const visibleItems = Math.floor(contentHeight / ITEM_HEIGHT);
                const items = explorerItems;
                const contentWidth = items.length > visibleItems ? EXP_WIDTH - 4 - SCROLL_BAR_WIDTH : EXP_WIDTH - 4;

                for (let i = 0; i < visibleItems && i + scrollOffset < items.length; i++) {
                    const itemY = ITEM_START_Y + i * ITEM_HEIGHT;
                    if (coords.y >= itemY && coords.y < itemY + ITEM_HEIGHT && coords.x >= x + 2 && coords.x < x + 2 + contentWidth) {
                        const actualIndex = i + scrollOffset;
                        const item = items[actualIndex];

                        if (explorerState.selectedIndex === actualIndex) {
                            if (item.type === 'folder') {
                                // Double click / Enter folder
                                playRetroNavigateSound();
                                if (item.name === "..") {
                                    setExplorerState(prev => ({ ...prev, currentFolderId: item.parentId || null, scrollOffset: 0, selectedIndex: null }));
                                } else {
                                    setExplorerState(prev => ({ ...prev, currentFolderId: item.id, scrollOffset: 0, selectedIndex: null }));
                                }
                            } else if ((fileExplorerMode === 'LOAD_SPRITES' || fileExplorerMode === 'LOAD_WORLD') && (item.type === 'file' || item.type === 'world')) {
                                // Double click to load file/world in LOAD mode
                                if (item.type === 'file' && item.data) {
                                    try {
                                        const loadedAssets = JSON.parse(item.data);
                                        onLoadAssets(loadedAssets);
                                        playRetroPromptSound();
                                        onCloseExplorer();
                                    } catch (err) {
                                        console.error("Failed to load assets", err);
                                        playRetroErrorSound();
                                    }
                                } else if (item.type === 'world') {
                                    try {
                                        const success = await loadWorld(item);
                                        if (success) {
                                            playRetroPromptSound();
                                            onCloseExplorer();
                                        } else {
                                            playRetroErrorSound();
                                        }
                                    } catch (err) {
                                        console.error("Failed to load world", err);
                                        playRetroErrorSound();
                                    }
                                }
                            }
                        } else {
                            // Select
                            setExplorerState(prev => ({ ...prev, selectedIndex: actualIndex }));
                        }
                        return;
                    }
                }

                // Click empty space deselects
                setExplorerState(prev => ({ ...prev, selectedIndex: null }));

            } else {
                // Click outside closes? Maybe not for better UX, keep open unless X clicked
                // onCloseExplorer(); 
            }
            return;
        }

        if (mode !== 'EDIT') return;

        const gridX = Math.floor(coords.x / TILE_SIZE) * TILE_SIZE;
        const gridY = Math.floor(coords.y / TILE_SIZE) * TILE_SIZE;
        setEditSquarePos({ x: gridX, y: gridY });
        if (gridX === level.playerStartPos.x && gridY === level.playerStartPos.y && e.button === 0) {
            setDragState({ asset: { id: 'player', assetId: 'player', x: gridX, y: gridY }, isPlayer: true, offsetX: coords.x - gridX, offsetY: coords.y - gridY });
            return;
        }
        const assetToDrag = level.levelData.find(p => p.x === gridX && p.y === gridY);
        const baseAsset = assetToDrag ? assets[assetToDrag.assetId] : undefined;

        // Handle movable assets with click-and-hold detection
        // Single click = overwrite with selected asset
        // Click and hold (or drag) = grab and move the asset
        if (e.button === 0 && assetToDrag && isAssetMovable(baseAsset)) {
            // Record mouse down info for click-and-hold detection
            mouseDownInfo.current = {
                time: Date.now(),
                x: coords.x,
                y: coords.y,
                asset: assetToDrag
            };
            // Don't immediately enter drag mode - wait for mouse move or delay
            return;
        }

        setLevelDuringAction([...level.levelData]);
        affectedCoordsInAction.current.clear();
        const coordKey = `${gridX},${gridY}`;
        affectedCoordsInAction.current.add(coordKey);
        const action = (isErasing: boolean) => {
            editorActionState.current = isErasing ? 'erasing' : 'drawing';
            if (isErasing) { setLevelDuringAction(current => current ? current.filter(p => p.x !== gridX || p.y !== gridY) : null); }
            else {
                if (selectedAssetId === 'player') {
                    if (!isSolidTile(gridX, gridY)) {
                        onPlayerStartChange(gridX, gridY);
                    }
                    setLevelDuringAction(null);
                }
                else {
                    // Check if placement is valid (empty tile or ladder tile)
                    if (canPlaceAsset(gridX, gridY, selectedAssetId)) {
                        const isPuddle = assets[selectedAssetId]?.type === 'PUDDLE';
                        const newAsset: PlacedAsset = {
                            id: `${selectedAssetId}-${gridX}-${gridY}-${Math.random()}`,
                            assetId: selectedAssetId,
                            x: gridX,
                            y: gridY,
                            ...(isPuddle && { rotation: puddleRotation })
                        };
                        setLevelDuringAction(current => {
                            if (!current) return null;
                            // Remove all assets at this position (allow full overwriting)
                            const filtered = current.filter(p => p.x !== gridX || p.y !== gridY);
                            return [...filtered, newAsset];
                        });
                    }
                }
            }
        };
        action(e.button === 2);
        renderGame();
    }, [mode, getMouseCoords, level.playerStartPos, level.levelData, assets, selectedAssetId, onPlayerStartChange, renderGame, isSolidTile, canPlaceAsset, fileExplorerMode, onCloseExplorer, explorerItems, explorerState, dbData, onLoadAssets, saveSpritesheet, updateSpritesheet, onCommitChanges]);

    const handleMouseUp = useCallback(() => {
        if (mode !== 'EDIT') return;

        // Handle single-click on movable asset (click without drag)
        if (mouseDownInfo.current && !dragState) {
            const asset = mouseDownInfo.current.asset;
            if (asset) {
                const clickedAssetType = assets[asset.assetId]?.type;
                const selectedAssetType = assets[selectedAssetId]?.type;

                // Special behavior for puddles: if clicking on a puddle with puddle selected, rotate it
                if (clickedAssetType === 'PUDDLE' && selectedAssetType === 'PUDDLE') {
                    const newRotation = ((asset.rotation ?? 0) + 90) % 360;
                    playRetroClickSound();
                    commitAction([{
                        x: asset.x,
                        y: asset.y,
                        assetId: asset.assetId,
                        rotation: newRotation
                    }]);
                } else {
                    // Single click detected - overwrite with selected asset
                    const isPuddle = selectedAssetType === 'PUDDLE';
                    commitAction([{
                        x: asset.x,
                        y: asset.y,
                        assetId: selectedAssetId,
                        ...(isPuddle && { rotation: puddleRotation })
                    }]);
                }
            }
            mouseDownInfo.current = null;
            renderGame();
            return;
        }

        if (dragState) {
            const newX = editSquarePos.x;
            const newY = editSquarePos.y;
            const clampedX = Math.max(0, Math.min(GAME_WIDTH - TILE_SIZE, newX));
            const clampedY = Math.max(0, Math.min(GAME_HEIGHT - TILE_SIZE, newY));
            if (dragState.isPlayer) {
                if (!isSolidTile(clampedX, clampedY)) {
                    onPlayerStartChange(clampedX, clampedY);
                }
            }
            else {
                // Validate that the drag destination is empty or only has a ladder
                if (canPlaceAsset(clampedX, clampedY, dragState.asset.assetId)) {
                    onMoveAsset(dragState.asset.id, clampedX, clampedY);
                }
                // Otherwise, the asset stays in its original position
            }
            setDragState(null);
            editorActionState.current = 'none';
            renderGame();
            return;
        }
        if (levelDuringAction) {
            const changes: { x: number, y: number, assetId: string | null, rotation?: number }[] = [];
            const originalMap = new Map<string, { id: string, rotation?: number }>(localLevelData.map(p => [`${p.x},${p.y}`, { id: p.assetId, rotation: p.rotation }]));
            const newMap = new Map<string, { id: string, rotation?: number }>(levelDuringAction.map(p => [`${p.x},${p.y}`, { id: p.assetId, rotation: p.rotation }]));

            affectedCoordsInAction.current.forEach(key => {
                const [x, y] = key.split(',').map(Number);
                const originalData = originalMap.get(key);
                const newData = newMap.get(key);
                if (originalData?.id !== newData?.id || originalData?.rotation !== newData?.rotation) {
                    changes.push({
                        x, y,
                        assetId: newData?.id || null,
                        ...(newData?.rotation !== undefined && { rotation: newData.rotation })
                    });
                }
            });
            commitAction(changes);
            setLevelDuringAction(null);
            affectedCoordsInAction.current.clear();
        }
        editorActionState.current = 'none';
    }, [mode, dragState, levelDuringAction, localLevelData, commitAction, onPlayerStartChange, onMoveAsset, renderGame, editSquarePos, isSolidTile, canPlaceAsset, selectedAssetId, assets, puddleRotation]);

    return (
        <div ref={containerRef} className="w-full h-full flex items-center justify-center bg-gray-900 select-none">
            <div className={themeInfo.screenEffect || ""} style={{ width: GAME_WIDTH, height: GAME_HEIGHT }}>
                <canvas
                    ref={canvasRef}
                    width={GAME_WIDTH}
                    height={GAME_HEIGHT}
                    onMouseMove={handleMouseMove}
                    onMouseDown={handleMouseDown}
                    onMouseUp={handleMouseUp}
                    onMouseLeave={handleMouseUp}
                    onContextMenu={(e) => e.preventDefault()}
                    className="block w-full h-full"
                />
                {mode === 'PLAY' && (gameState !== 'playing' || !isFontLoaded) && (
                    <div className={`game-overlay ${isFontLoaded ? 'font-loaded' : 'font-loading'}`} style={{ backgroundColor: 'rgba(0,0,0,0.7)' }}>
                        {gameState === 'dead' && (
                            <>
                                <div className="game-overlay-title" style={{ color: palette[4] }}>GAME OVER</div>
                                <div className="game-overlay-subtitle" style={{ color: palette[11] }}>PRESS ANY KEY</div>
                            </>
                        )}
                        {gameState === 'won' && (
                            <>
                                <div className="game-overlay-title" style={{ color: palette[14] }}>YOU WIN!</div>
                                <div className="game-overlay-subtitle" style={{ color: palette[11] }}>PRESS ANY KEY</div>
                            </>
                        )}
                    </div>
                )}
                {errorMessage && (
                    <div className="absolute top-4 left-1/2 -translate-x-1/2 bg-red-600 text-white px-4 py-2 rounded shadow-lg text-xs font-sans z-50">
                        {errorMessage}
                    </div>
                )}
            </div>
        </div>
    );
};

export default GameCanvas;
