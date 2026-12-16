import portrait from "../../../../../../../../desktop/renderer/lulu.png";

export function Logo({ size = 24 }: { size?: number }) {
  return (
    <img
      src={portrait}
      alt="噜噜"
      width={size}
      height={size}
      className="shrink-0 object-contain"
      draggable={false}
    />
  );
}
