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

export function InviteChannelIcon({ size = 13, ...props }: IconProps) {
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
      <path d="M2 8H10.5" />
      <path d="M7.5 4.8L10.8 8L7.5 11.2" />
      <path d="M10 2.5H13.5V13.5H10" />
    </svg>
  );
}

export function EditChannelIcon({ size = 13, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <path d="M2.5 13.5L5.8 12.7L13.2 5.3L10.7 2.8L3.3 10.2L2.5 13.5Z" />
      <path d="M9.1 4.4L11.6 6.9" />
    </svg>
  );
}

export function DeleteChannelIcon({ size = 13, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <path d="M3 4.5H13" />
      <path d="M6 4.5V2.8H10V4.5" />
      <path d="M4.5 4.5L5.2 13.2H10.8L11.5 4.5" />
      <path d="M7 7V10.8" />
      <path d="M9 7V10.8" />
    </svg>
  );
}

export function UsersOnlineIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <circle cx="6.2" cy="5.5" r="2.2" />
      <path d="M2.2 13.2C2.2 10.9 4 9.5 6.2 9.5C8.4 9.5 10.2 10.9 10.2 13.2" />
      <circle cx="11.4" cy="6.2" r="1.6" />
      <path d="M11.6 9.8C13.1 10 14.1 11.2 14.1 13.2" />
    </svg>
  );
}

export function LockIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <rect x="3.2" y="7.2" width="9.6" height="6.3" />
      <path d="M5.4 7.2V5.1C5.4 3.6 6.5 2.5 8 2.5C9.5 2.5 10.6 3.6 10.6 5.1V7.2" />
    </svg>
  );
}

export function UnlockIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <rect x="3.2" y="7.2" width="9.6" height="6.3" />
      <path d="M5.4 7.2V5.1C5.4 3.6 6.5 2.5 8 2.5C9.2 2.5 10.2 3.2 10.5 4.3" />
    </svg>
  );
}

export function ClockIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <circle cx="8" cy="8" r="5.5" />
      <path d="M8 4.8V8.2L10.4 9.6" />
    </svg>
  );
}

export function MicIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <rect x="5.8" y="2.2" width="4.4" height="6.8" rx="2.2" />
      <path d="M3.6 7.8C3.6 10.2 5.5 12 8 12C10.5 12 12.4 10.2 12.4 7.8" />
      <path d="M8 12V14" />
      <path d="M5.6 14H10.4" />
    </svg>
  );
}

export function QueueFifoIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.5}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <path d="M2.5 4H13.5" />
      <path d="M2.5 8H10.5" />
      <path d="M2.5 12H8" />
      <path d="M11 10.2L13.5 12L11 13.8" />
    </svg>
  );
}

export function MusicWaveIcon({ size = 12, ...props }: IconProps) {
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
      <path d="M2.5 9.5V6.5" />
      <path d="M5.2 12V4" />
      <path d="M8 13.5V2.5" />
      <path d="M10.8 11V5" />
      <path d="M13.5 9.5V6.5" />
    </svg>
  );
}

export function MusicNoteIcon({ size = 14, ...props }: IconProps) {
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
      <path d="M6.2 11.4V3.4L13 2V9.8" />
      <path d="M6.2 6L13 4.6" />
      <circle cx="4.3" cy="11.6" r="1.9" fill="currentColor" stroke="none" />
      <circle cx="11.1" cy="10" r="1.9" fill="currentColor" stroke="none" />
    </svg>
  );
}

export function CheckJoinIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="square"
      strokeLinejoin="miter"
      aria-hidden="true"
      {...props}
    >
      <path d="M2.8 8.3L6.4 11.8L13.2 4.5" />
    </svg>
  );
}

export function CloseRejectIcon({ size = 12, ...props }: IconProps) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.8}
      strokeLinecap="square"
      aria-hidden="true"
      {...props}
    >
      <path d="M3.8 3.8L12.2 12.2" />
      <path d="M12.2 3.8L3.8 12.2" />
    </svg>
  );
}
