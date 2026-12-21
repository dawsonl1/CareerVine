import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  devIndicators: false,
  // sharp's native libvips library (CAR-281). Next 16's file tracer bundles
  // sharp's JS, its platform binding and the libvips package's metadata, but
  // not the shared library itself (libvips-cpp.so.*), so every route that
  // loads src/lib/photo-thumb.ts (bundle subscribe, contact import, photo
  // upload) died at module load on Vercel with ERR_DLOPEN_FAILED. Shipping
  // the platform package's lib folder explicitly restores it; the glob
  // matches whichever platform the build runs on (linux-x64 on Vercel).
  outputFileTracingIncludes: {
    "/**/*": ["./node_modules/@img/sharp-libvips-*/lib/**/*"],
  },
  async rewrites() {
    return {
      // Serve the standalone feature guide on the docs subdomain.
      // Host-scoped, so the main app's routing is untouched.
      beforeFiles: [
        {
          source: "/:path*",
          has: [{ type: "host", value: "docs.careervine.app" }],
          destination: "/docs/index.html",
        },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
