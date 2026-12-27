import type { SVGProps } from "react";

interface IconProps extends SVGProps<SVGSVGElement> {
  size?: number;
}

export function VolumeOnIcon({ size = 13, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <path d="M2.5 6H5.5L9 3V13L5.5 10H2.5V6Z" fill="currentColor" stroke="none" />
      <path d="M11.2 5.2C12.3 6.3 12.3 9.7 11.2 10.8" />
      <path d="M13.2 3.4C15.1 5.3 15.1 10.7 13.2 12.6" />
    </svg>
  );
}

export function VolumeLowIcon({ size = 13, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <path d="M2.5 6H5.5L9 3V13L5.5 10H2.5V6Z" fill="currentColor" stroke="none" />
      <path d="M11.4 5.4C12.5 6.5 12.5 9.5 11.4 10.6" />
    </svg>
  );
}

export function VolumeMutedIcon({ size = 13, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <path d="M2.5 6H5.5L9 3V13L5.5 10H2.5V6Z" fill="currentColor" stroke="none" />
      <path d="M11.2 6L14.6 10" />
      <path d="M14.6 6L11.2 10" />
    </svg>
  );
}

export function RefreshIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="square"
      aria-hidden="true"
      {...props}
    >
      <path d="M13 8A5 5 0 1 1 11.4 4.3" />
      <path d="M11.5 1.8V4.8H8.5" />
    </svg>
  );
}

export function RadioSignalIcon({ size = 11, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.6}
      strokeLinecap="square"
      aria-hidden="true"
      {...props}
    >
      <circle cx="8" cy="8" r="1.8" fill="currentColor" stroke="none" />
      <path d="M5.1 5.1C3.6 6.6 3.6 9.4 5.1 10.9" />
      <path d="M10.9 5.1C12.4 6.6 12.4 9.4 10.9 10.9" />
      <path d="M2.9 2.9C0.4 5.4 0.4 10.6 2.9 13.1" />
      <path d="M13.1 2.9C15.6 5.4 15.6 10.6 13.1 13.1" />
    </svg>
  );
}

export function PlayIcon({ size = 10, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <path d="M4 2.5L13 8L4 13.5V2.5Z" />
    </svg>
  );
}

export function StopIcon({ size = 10, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      {...props}
    >
      <rect x="3.5" y="3.5" width="9" height="9" />
    </svg>
  );
}
