// Run as the web runtime user, both after image construction and before accepting requests.
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SOURCE_DIRECTORY } from "@aihot/industry/source-directory";

export const CLIENT_DIR = path.resolve(import.meta.dirname, "build/client");

export async function validateStaticAssets(): Promise<void> {
  async function visit(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file);
      else {
        const handle = await open(file, "r");
        await handle.close();
      }
    }
  }
  await visit(CLIENT_DIR);
  // Walking the files alone cannot detect a configured logo missing from the image.
  for (const source of SOURCE_DIRECTORY) {
    const file = path.join(CLIENT_DIR, source.logo);
    if (!(await stat(file)).isFile()) throw new Error(`Static logo is not a file: ${source.logo}`);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await validateStaticAssets();
  console.log("Static assets are readable and all configured source logos exist");
}
