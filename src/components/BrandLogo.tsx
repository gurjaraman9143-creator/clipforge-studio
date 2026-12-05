import React from 'react';

export const BrandLogo: React.FC<{ size?: number }> = ({ size = 24 }) => (
  <svg
    width={size}
    height={size}
    viewBox="0 0 28 28"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-hidden="true"
    className="shrink-0"
  >
    <rect x="2" y="2" width="24" height="24" rx="6" fill="#181C25" stroke="rgba(255,255,255,0.14)" strokeWidth="1.2" />
    <path
      d="M8.5 9.5L13.5 14L8.5 18.5"
      stroke="#3B82F6"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
    <rect x="14.5" y="8.5" width="5.5" height="11" rx="1.5" fill="#F1F3F5" />
    <line x1="14.5" y1="14" x2="20" y2="14" stroke="#0B0D11" strokeWidth="1.4" />
  </svg>
);
