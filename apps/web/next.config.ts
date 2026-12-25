import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  transpilePackages: [
    "@replayloom/core",
    "@replayloom/contracts",
    "@replayloom/task-runtime",
    "@replayloom/artifact-store",
    "@replayloom/policy",
  ],
  eslint: { ignoreDuringBuilds: true },
};

export default nextConfig;
