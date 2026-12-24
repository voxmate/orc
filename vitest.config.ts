import {fileURLToPath} from "node:url";
import {defineConfig} from "vitest/config";

const here = fileURLToPath(new URL(".", import.meta.url));

export default defineConfig({
    resolve: {
        alias: {
            "@voxmate/voxmate/utility": `${here}../common/utility`,
            "@voxmate/voxmate/types": `${here}../common/types.d.ts`,
            "@voxmate/voxmate": `${here}../common/voxmate.ts`,
            "voxmate/voxmate": `${here}../common/voxmate.ts`,
            "voxmate/utility": `${here}../common/utility`
        }
    },
    test: {
        include: ["*.test.ts", "spatial/**/*.test.ts"],
        setupFiles: ["./testSetup.ts"]
    }
});
