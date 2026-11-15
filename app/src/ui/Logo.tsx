// The app mark (three stacked slabs, from design/logo/strata-icon-a-layers.png).
// Every use goes through here so swapping the artwork is a one-file change.
import small from "../assets/strata-logo-64.png";
import large from "../assets/strata-logo-160.png";

export function Logo({ size = 18 }: { size?: number }) {
  return <img className="logo" src={size > 32 ? large : small} width={size} height={size} alt="" draggable={false} />;
}
