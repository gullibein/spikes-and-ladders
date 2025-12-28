import { init, i, id } from "@instantdb/react";

// InstantDB App ID
const APP_ID = "465b0207-de53-4c23-8468-c6f1e3ced7d5";

// Password hash for protected folders (simple hash - in production use proper auth)
// This is a SHA-256 hash - you can change the password by updating this hash
export const PROTECTED_FOLDER_PASSWORD_HASH = "68d108f71af106bc68a71f9a2cc82e39a55a7184d75ecc9a0dc0d64121c82013"; // password: "kusumummi"

// Simple hash function for password verification (client-side only)
export async function hashPassword(password: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(password);
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map(b => b.toString(16).padStart(2, '0')).join('');
}

// Define the schema for our spritesheet storage
const schema = i.schema({
  entities: {
    // Folders for organizing spritesheets
    folders: i.entity({
      name: i.string(),
      parentId: i.string().optional(), // null for root-level folders
      createdAt: i.number(),
      isProtected: i.boolean().optional(), // view-only protection
    }),
    // Spritesheet files (metadata only - PNG stored via Storage API)
    spritesheets: i.entity({
      name: i.string(),
      folderId: i.string().optional(), // which folder this belongs to
      createdAt: i.number(),
      // Store the path to the PNG file in storage
      pngPath: i.string().optional(),
      // Store assets JSON data directly for quick access
      assetsJson: i.string(),
      isDefault: i.boolean().optional(), // marks the default spritesheet to load on startup
    }),
    // World files (complete game saves with levels, sprites, physics, and theme)
    worlds: i.entity({
      name: i.string(),
      folderId: i.string().optional(), // which folder this belongs to
      createdAt: i.number(),
      // Paths to stored files
      levelsTextPath: i.string(), // path to levels.txt file
      spritesheetPngPath: i.string(), // path to spritesheet.png file
      // Metadata stored as JSON
      spritesheetMetadata: i.string(), // JSON containing world info
    }),
    // $files is a built-in entity for InstantDB Storage
    $files: i.entity({
      path: i.string().unique().indexed(),
      url: i.string(),
    }),
  },
});

// Initialize the database
export const db = init({ appId: APP_ID, schema });

// Export the id helper for generating unique IDs
export { id };

// Type exports for use in components
export type Schema = typeof schema;
export type Folder = {
  id: string;
  name: string;
  parentId?: string;
  createdAt: number;
  isProtected?: boolean;
};
export type Spritesheet = {
  id: string;
  name: string;
  folderId?: string;
  createdAt: number;
  pngPath?: string;
  assetsJson: string;
  isDefault?: boolean;
};
export type World = {
  id: string;
  name: string;
  folderId?: string;
  createdAt: number;
  levelsTextPath: string;
  spritesheetPngPath: string;
  spritesheetMetadata: string;
};
