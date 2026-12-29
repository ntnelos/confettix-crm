import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // The browser that prints quotes and orders to PDF. Its binary is not imported by code, so it is listed here.
  serverExternalPackages: ['@sparticuz/chromium', 'puppeteer-core'],
  outputFileTracingIncludes: {
    '/api/documents/**': ['./node_modules/@sparticuz/chromium/bin/**'],
  },
};

export default nextConfig;
