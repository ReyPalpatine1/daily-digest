import type { NextConfig } from "next";

// 모든 응답에 붙이는 보안 헤더.
// - 다른 사이트가 우리 화면을 iframe에 넣어 클릭을 유도하는 공격(클릭재킹)을 막는다.
// - 스크립트 출처를 제한하는 CSP는 Report-Only로만 둔다. 아무것도 막지 않고 위반만 /api/csp-report로 알린다.
//   위반 기록에 정상 기능(토스·카카오·유튜브·쿠팡 등)이 없는 것을 확인한 뒤에 실제 정책으로 옮긴다.
const cspReportOnly = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline' https://*.tosspayments.com https://t1.kakaocdn.net https://challenges.cloudflare.com https://static.cloudflareinsights.com",
  "style-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net",
  "font-src 'self' data: https://cdn.jsdelivr.net",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https://*.supabase.co wss://*.supabase.co https://*.tosspayments.com https://*.kakao.com https://cloudflareinsights.com",
  "frame-src 'self' https://www.youtube-nocookie.com https://www.youtube.com https://ads-partners.coupang.com https://challenges.cloudflare.com https://*.tosspayments.com",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "form-action 'self' https://*.tosspayments.com https://*.kakao.com",
  'report-uri /api/csp-report',
].join('; ');

const securityHeaders = [
  { key: 'Content-Security-Policy', value: "frame-ancestors 'none'; base-uri 'self'; object-src 'none'" },
  { key: 'Content-Security-Policy-Report-Only', value: cspReportOnly },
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