import { describe, it, expect } from "vitest";
import nextConfig from "../../next.config";

/**
 * CAR-281: Next 16's file tracer ships sharp's JS and binding but not the
 * libvips shared library, so photo-thumb.ts (bundle subscribe, contact import,
 * photo upload) crashed at module load on Vercel. next.config.ts must keep
 * shipping the libvips lib folder on every route.
 */
describe("next.config sharp tracing", () => {
  it("ships sharp's native libvips library with the server functions", () => {
    const includes = nextConfig.outputFileTracingIncludes ?? {};
    const globs = Object.entries(includes)
      .filter(([route]) => route === "/**/*")
      .flatMap(([, files]) => files);
    expect(globs).toContain("./node_modules/@img/sharp-libvips-*/lib/**/*");
  });
});
