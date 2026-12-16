/** @type {import('tailwindcss').Config} */
module.exports = {
  content: ["./src/renderer/**/*.{js,ts,jsx,tsx,html}"],
  darkMode: "class",
  theme: {
    extend: {
      screens: {
        "min-420": "420px",
      },
      colors: {
        // <alpha-value> enables bg-background/80 glass tints over native vibrancy
        background: "hsl(var(--background) / calc(<alpha-value> * var(--glass-a, 1)))",
        foreground: "hsl(var(--foreground) / <alpha-value>)",
        border: "hsl(var(--border) / <alpha-value>)",
        input: "hsl(var(--input) / <alpha-value>)",
        ring: "hsl(var(--ring) / <alpha-value>)",
        card: {
          DEFAULT: "hsl(var(--card) / calc(<alpha-value> * var(--glass-a, 1)))",
          foreground: "hsl(var(--card-foreground) / <alpha-value>)",
        },
        popover: {
          DEFAULT: "hsl(var(--popover) / <alpha-value>)",
          foreground: "hsl(var(--popover-foreground) / <alpha-value>)",
        },
        primary: {
          DEFAULT: "hsl(var(--primary) / <alpha-value>)",
          foreground: "hsl(var(--primary-foreground) / <alpha-value>)",
          // the one tinted surface of the accent: bg-primary-soft
          soft: "hsl(var(--primary) / 0.1)",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary) / <alpha-value>)",
          foreground: "hsl(var(--secondary-foreground) / <alpha-value>)",
        },
        muted: {
          DEFAULT: "hsl(var(--muted) / <alpha-value>)",
          foreground: "hsl(var(--muted-foreground) / <alpha-value>)",
        },
        accent: {
          DEFAULT: "hsl(var(--accent) / <alpha-value>)",
          foreground: "hsl(var(--accent-foreground) / <alpha-value>)",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive) / <alpha-value>)",
          foreground: "hsl(var(--destructive-foreground) / <alpha-value>)",
        },
        // Three text roles: text-foreground (primary), text-ink-secondary, text-muted-foreground (meta, captions)
        "ink-secondary": "hsl(var(--text-secondary) / <alpha-value>)",
        // Semantic colours carry meaning only: a good change, an error, something waiting
        positive: "hsl(var(--positive) / <alpha-value>)",
        negative: "hsl(var(--negative) / <alpha-value>)",
        warning: "hsl(var(--warning) / <alpha-value>)",
        // Hairlines: the primary text colour at 8% and 12% — border-hairline, border-hairline-strong
        hairline: {
          DEFAULT: "hsl(var(--foreground) / 0.08)",
          strong: "hsl(var(--foreground) / 0.12)",
        },
        // Window frame: bg-stage (the window), bg-panel (sidebar, content, dock), bg-raised (what lies on a panel), alpha fills
        stage: "hsl(var(--stage) / calc(<alpha-value> * var(--glass-a, 1)))",
        panel: "hsl(var(--panel) / calc(<alpha-value> * var(--glass-a, 1)))",
        raised: "hsl(var(--raised) / <alpha-value>)",
        wait: "hsl(var(--wait) / <alpha-value>)",
        fill: {
          1: "hsl(var(--foreground) / 0.05)",
          2: "hsl(var(--foreground) / 0.09)",
          3: "hsl(var(--foreground) / 0.14)",
        },
        "tl-background": "hsl(var(--tl-background) / calc(<alpha-value> * var(--glass-a, 1)))",
        "input-background": "hsl(var(--input-background) / <alpha-value>)",
        "plan-mode": {
          DEFAULT: "hsl(var(--plan-mode) / <alpha-value>)",
          foreground: "hsl(var(--plan-mode-foreground) / <alpha-value>)",
        },
      },
      // font-serif is the New York of mastheads and page titles (--font-serif in globals.css)
      fontFamily: {
        serif: ["var(--font-serif)"],
      },
      // Type scale 12 / 13 / 14 / 16 / 20 / 28 / 40, weights 400 and 500
      fontSize: {
        meta: ["12px", { lineHeight: "16px" }],
        caption: ["13px", { lineHeight: "20px" }],
        body: ["14px", { lineHeight: "20px" }],
        lead: ["16px", { lineHeight: "24px" }],
        title: ["20px", { lineHeight: "28px" }],
        display: ["28px", { lineHeight: "34px" }],
        masthead: ["40px", { lineHeight: "44px" }],
      },
      boxShadow: {
        soft: "0 1px 2px rgba(0, 0, 0, 0.05)",
        float: "0 8px 24px rgba(0, 0, 0, 0.06)",
      },
      // Radii: 6 small controls, chips, inputs / 8 buttons, menus, rows / 12 cards, popovers, panels / 18 dialogs, sheets
      // rounded-full stays for avatars, dots and true pills; leftovers (rounded, 2xl, 3xl) converge on the scale
      borderRadius: {
        DEFAULT: "var(--radius-sm)",
        sm: "var(--radius-sm)",
        md: "var(--radius-md)",
        lg: "var(--radius-lg)",
        xl: "var(--radius-xl)",
        "2xl": "var(--radius-xl)",
        "3xl": "var(--radius-xl)",
      },
      // Motion: one curve, 150ms by default (120 to 200ms range), no springs
      transitionDuration: {
        DEFAULT: "150ms",
      },
      transitionTimingFunction: {
        DEFAULT: "cubic-bezier(0.2, 0, 0, 1)",
        out: "cubic-bezier(0.2, 0, 0, 1)",
      },
    },
  },
  plugins: [require("@tailwindcss/typography"), require("tailwindcss-animate"), require("@tailwindcss/container-queries")],
}
