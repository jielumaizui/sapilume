import type { ResolvedTheme } from '../../preferences/ui-preferences';
import styles from './garden.module.css';

export function GardenIllustration({ theme }: { theme: ResolvedTheme }) {
  return (
    <svg
      className={styles.illustration}
      data-garden-illustration
      viewBox="0 0 1200 520"
      preserveAspectRatio="xMidYMid meet"
      aria-hidden="true"
      focusable="false"
    >
      <defs>
        <linearGradient id="garden-sky" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="var(--garden-sky-top)" />
          <stop offset="1" stopColor="var(--garden-sky-bottom)" />
        </linearGradient>
        <linearGradient id="garden-ground" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stopColor="var(--garden-grass-light)" />
          <stop offset="1" stopColor="var(--garden-grass-deep)" />
        </linearGradient>
        <radialGradient id="garden-glow">
          <stop offset="0" stopColor="var(--garden-glow)" stopOpacity="0.78" />
          <stop offset="1" stopColor="var(--garden-glow)" stopOpacity="0" />
        </radialGradient>
        <filter id="garden-soft-shadow" x="-20%" y="-20%" width="140%" height="160%">
          <feDropShadow dx="0" dy="9" stdDeviation="10" floodColor="var(--paper-deep)" floodOpacity="0.32" />
        </filter>
      </defs>

      <rect width="1200" height="520" rx="38" fill="url(#garden-sky)" />
      <ellipse cx="920" cy="95" rx="210" ry="150" fill="url(#garden-glow)" />

      {theme === 'dawn' ? (
        <g className={styles.celestial} data-garden-celestial>
          <circle cx="964" cy="82" r="40" fill="var(--sun)" opacity="0.9" />
          <circle cx="964" cy="82" r="64" fill="none" stroke="var(--sun)" strokeWidth="2" opacity="0.24" />
        </g>
      ) : (
        <g className={styles.celestial} data-garden-celestial>
          <circle cx="970" cy="86" r="43" fill="var(--garden-moon)" />
          <circle cx="990" cy="67" r="42" fill="var(--garden-sky-top)" />
          {[
            [95, 70, 2.5],
            [184, 112, 1.8],
            [280, 64, 2.2],
            [374, 128, 1.5],
            [490, 72, 2],
            [610, 115, 1.4],
            [742, 60, 2.1],
            [1075, 130, 1.8],
            [1130, 64, 1.4],
          ].map(([cx, cy, radius]) => (
            <circle
              key={`${cx}-${cy}`}
              cx={cx}
              cy={cy}
              r={radius}
              fill="var(--garden-moon)"
              opacity="0.74"
            />
          ))}
        </g>
      )}

      <path
        d="M0 310C145 265 250 279 356 306C474 337 584 328 700 292C833 251 982 264 1200 315V520H0Z"
        fill="var(--garden-hill-back)"
      />
      <path
        d="M0 360C132 320 254 331 376 366C510 405 664 364 790 333C942 296 1080 326 1200 365V520H0Z"
        fill="url(#garden-ground)"
      />

      <g className={styles.grass} opacity="0.46">
        <path d="M50 442Q55 411 65 393M63 441Q73 407 88 390M77 444Q87 420 102 408" />
        <path d="M156 470Q161 432 173 414M171 469Q181 431 196 410M186 470Q196 442 210 429" />
        <path d="M326 444Q331 414 343 397M341 445Q351 410 366 392M355 446Q365 421 379 407" />
        <path d="M614 474Q619 439 631 420M629 474Q639 435 655 415M644 475Q654 448 669 432" />
        <path d="M850 447Q855 413 867 395M865 447Q875 409 891 390M880 448Q890 422 905 407" />
        <path d="M1102 470Q1107 436 1119 417M1117 471Q1127 433 1143 412M1132 472Q1142 445 1157 429" />
      </g>

      <g filter="url(#garden-soft-shadow)">
        <g transform="translate(214 182)">
          <path className={styles.stem} d="M8 236C20 167 7 104 18 45" />
          <path className={styles.leaf} d="M14 153C-20 132-45 141-48 169C-19 177 2 170 14 153Z" />
          <path className={styles.leaf} d="M15 116C47 92 74 100 78 128C49 140 27 133 15 116Z" />
          <g transform="translate(18 42)">
            <ellipse rx="27" ry="52" fill="var(--garden-flower-one)" transform="rotate(0) translate(0 -34)" />
            <ellipse rx="27" ry="52" fill="var(--garden-flower-one)" transform="rotate(72) translate(0 -34)" />
            <ellipse rx="27" ry="52" fill="var(--garden-flower-one)" transform="rotate(144) translate(0 -34)" />
            <ellipse rx="27" ry="52" fill="var(--garden-flower-one)" transform="rotate(216) translate(0 -34)" />
            <ellipse rx="27" ry="52" fill="var(--garden-flower-one)" transform="rotate(288) translate(0 -34)" />
            <circle r="22" fill="var(--garden-flower-center)" />
          </g>
        </g>

        <g transform="translate(475 205)">
          <path className={styles.stem} d="M0 220C-9 155 11 101 2 41" />
          <path className={styles.leaf} d="M-1 140C-34 119-57 130-58 156C-31 164-11 157-1 140Z" />
          <path className={styles.leaf} d="M1 177C32 153 58 161 61 186C33 197 12 191 1 177Z" />
          <g transform="translate(2 38)">
            <path d="M-62-12C-50-56-15-62 0-24C16-64 52-55 61-12C53 33 21 54 0 69C-23 53-55 32-62-12Z" fill="var(--garden-flower-two)" />
            <circle r="18" cy="4" fill="var(--garden-flower-center)" />
          </g>
        </g>

        <g transform="translate(744 190)">
          <path className={styles.stem} d="M2 238C16 172-5 111 6 48" />
          <path className={styles.leaf} d="M5 154C35 128 62 135 68 160C43 176 20 171 5 154Z" />
          <path className={styles.leaf} d="M5 190C-23 166-49 174-52 199C-25 209-6 204 5 190Z" />
          <g transform="translate(6 43)">
            {[0, 45, 90, 135, 180, 225, 270, 315].map((angle) => (
              <ellipse
                key={angle}
                rx="17"
                ry="48"
                fill="var(--garden-flower-three)"
                transform={`rotate(${angle}) translate(0 -35)`}
              />
            ))}
            <circle r="25" fill="var(--garden-flower-center)" />
          </g>
        </g>

        <g transform="translate(1004 212)">
          <path className={styles.stem} d="M0 216C-12 157 9 99 0 38" />
          <path className={styles.leaf} d="M-1 128C-31 108-54 117-57 143C-30 153-10 146-1 128Z" />
          <path className={styles.leaf} d="M0 168C29 144 55 151 59 176C32 188 11 183 0 168Z" />
          <g transform="translate(0 36)">
            {[0, 60, 120, 180, 240, 300].map((angle) => (
              <path
                key={angle}
                d="M0 4C-25-11-32-43-6-68C20-48 28-18 0 4Z"
                fill="var(--garden-flower-four)"
                transform={`rotate(${angle})`}
              />
            ))}
            <circle r="21" fill="var(--garden-flower-center)" />
          </g>
        </g>
      </g>
    </svg>
  );
}
