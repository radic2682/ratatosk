// The app mark: Ratatosk on a forked branch. The 160px image is the 3D render
// (design/logo/ratatosk-icon.png); the 64px one is the flat glyph made for small sizes
// (design/logo/ratatosk-icon-small.png). Every use goes through here so swapping the artwork is a one-file change.
import small from "../assets/ratatosk-logo-64.png";
import large from "../assets/ratatosk-logo-160.png";

export function Logo({ size = 18 }: { size?: number }) {
  return <img className="logo" src={size > 32 ? large : small} width={size} height={size} alt="" draggable={false} />;
}
