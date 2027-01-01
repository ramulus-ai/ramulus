import { Icon, type IconName } from "../icons.tsx";

/** Discovery shows the origin and accepted formats before opening a picker.
 * Keep the same controls compact inside editors and the contribution wizard. */
export function SourceButton({
  label,
  hint,
  icon,
  disabled,
  onClick,
}: {
  label: string;
  hint?: string | undefined;
  icon: IconName;
  disabled: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={hint ? "btn plugin-source-option" : "btn sm"}
      aria-description={hint}
      disabled={disabled}
      onClick={onClick}
    >
      {hint ? (
        <>
          <span className="plugin-hub-emblem">
            <Icon name={icon} />
          </span>
          <span className="plugin-grow">
            <strong>{label}</strong>
            <span className="plugin-caption" aria-hidden="true">
              {hint}
            </span>
          </span>
          <Icon name="chev" />
        </>
      ) : (
        label
      )}
    </button>
  );
}
