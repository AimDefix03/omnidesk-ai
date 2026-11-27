import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  agentRules: false,
  async headers() {
    const sensitivePageHeaders = [
      { key: "Referrer-Policy", value: "no-referrer" },
      { key: "Cache-Control", value: "no-store" },
      { key: "X-Robots-Tag", value: "noindex, nofollow" },
    ];
    return ["/book/:path*", "/join"].map((source) => ({ source, headers: sensitivePageHeaders }));
  },
};

export default nextConfig;
