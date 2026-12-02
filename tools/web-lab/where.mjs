// Folders the experiments read: the test toolchain (WP_TOOLCHAIN, default ~/mpv-build) and your films (WP_FILM_DIR, default ~/Downloads/media).
import os from "node:os";
import path from "node:path";
export const TC = (process.env.WP_TOOLCHAIN ?? path.join(os.homedir(), "mpv-build")).replaceAll("\\", "/");
export const FILMS_DIR = (process.env.WP_FILM_DIR ?? path.join(os.homedir(), "Downloads", "media")).replaceAll("\\", "/");
