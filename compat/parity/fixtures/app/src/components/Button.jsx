// Fixture for the parity suite (figma_ds_*, code connect tools): a small React component with CSS variables.
import "./button.css";

export function Button({ label, disabled }) {
  return (
    <button className="btn" disabled={disabled} aria-label={label}>
      {label}
    </button>
  );
}
