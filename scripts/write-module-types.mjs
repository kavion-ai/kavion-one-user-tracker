// Marks each build folder with its module type so Node resolves the
// `.js` files correctly whichever entry point ("import" / "require") is used.
import { writeFileSync } from "node:fs";

writeFileSync("dist/esm/package.json", JSON.stringify({ type: "module" }) + "\n");
writeFileSync("dist/cjs/package.json", JSON.stringify({ type: "commonjs" }) + "\n");
