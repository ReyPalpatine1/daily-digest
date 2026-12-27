import type { NextConfig } from "next";

// 모든 응답에 붙이는 보안 헤더.
// - 다른 사이트가 우리 화면을 iframe에 넣어 클릭을 유도하는 공격(클릭재킹)을 막는다.
// - 스크립트 출처를 제한하는 CSP는 두지 않는다(토스·카카오·유튜브·쿠팡 스크립트를 먼저 정리해야 한다).
const securityHeaders = [
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
  { key: 'X-Frame-Options', value: 'DENY' },
  { key: 'X-Content-Type-Options', value: 'nosniff' },
  { key: 'Referrer-Policy', value: 'strict-origin-when-cross-origin' },
  { key: 'Strict-Transport-Security', value: 'max-age=31536000' },
  { key: 'Permissions-Policy', value: 'camera=(), microphone=(), geolocation=()' },
];

const nextConfig: NextConfig = {
  poweredByHeader: false,
  async headers() {
    return [{ source: '/:path*', headers: securityHeaders }];
  },
  experimental: {
    serverActions: {
      bodySizeLimit: '2mb',
    },
  },
};

export default nextConfig;