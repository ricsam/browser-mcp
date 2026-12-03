/**
 * Must be the MCP App's first import: zod probes `new Function` (eval) when
 * schemas are created at module load, which the host's CSP (no unsafe-eval)
 * reports as a violation. Disabling the JIT first avoids the probe entirely.
 */
import { config } from "zod/v4/core";

config({ jitless: true });
