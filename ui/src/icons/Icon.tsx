import React from "react";
import { ICON_PATHS } from "./paths";
import type { IconName, IconSize, IconTone } from "./types";

const SIZE_PX: Record<IconSize, number> = {
  xs: 16,
  sm: 18,
  md: 20,
  lg: 22,
};

export interface IconProps {
  name: IconName;
  size?: IconSize;
  tone?: IconTone;
  spin?: boolean;
  rotate?: 0 | 90 | 180 | 270;
  className?: string;
}

export const Icon: React.FC<IconProps> = ({
  name,
  size = "sm",
  tone = "default",
  spin = false,
  rotate = 0,
  className = "",
}) => {
  const px = SIZE_PX[size];
  const d = ICON_PATHS[name];
  const classes = [
    "kava-icon",
    `kava-icon--${size}`,
    tone !== "default" ? `kava-icon--tone-${tone}` : "",
    spin ? "kava-icon--spin" : "",
    rotate ? `kava-icon--rot-${rotate}` : "",
    className,
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <svg
      className={classes}
      width={px}
      height={px}
      viewBox="0 -960 960 960"
      fill="currentColor"
      stroke="currentColor"
      strokeLinejoin="round"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  );
};
