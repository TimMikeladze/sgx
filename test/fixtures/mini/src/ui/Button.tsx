import { formatName } from "../util/format.ts";

export interface ButtonProps {
  label: string;
  onClick?: () => void;
}

export function Button({ label, onClick }: ButtonProps) {
  return <button onClick={onClick}>{formatName(label)}</button>;
}
