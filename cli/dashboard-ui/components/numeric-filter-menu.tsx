import { useImperativeHandle, useRef, type Ref } from "react";

export type NumericFilterMenuHandle = {
  applyEdit: () => boolean;
};

type NumericFilterMenuProps = {
  ref: Ref<NumericFilterMenuHandle>;
  label: string;
  options: readonly number[];
  bounds: { min: number; max: number };
  defaultValue: number;
  value: number;
  customValue: number | null;
  onApply: (value: number) => void;
  onClose: () => void;
  onSaveCustom: (value: number) => void;
};

export function NumericFilterMenu({
  ref,
  label,
  options,
  bounds,
  defaultValue,
  value,
  customValue,
  onApply,
  onClose,
  onSaveCustom,
}: NumericFilterMenuProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const savedValue = customValue !== null && !options.includes(customValue) ? customValue : "";

  const applyInput = (input: HTMLInputElement) => {
    if (!input.reportValidity()) return false;

    const option = input.valueAsNumber;
    if (!options.includes(option)) onSaveCustom(option);
    onApply(option);
    return true;
  };

  useImperativeHandle(ref, () => ({
    applyEdit() {
      const input = inputRef.current;
      if (!input || (input.value === input.defaultValue && !input.validity.badInput)) return true;
      return applyInput(input);
    },
  }));

  return (
    <div className="filter-menu-content">
      <p className="filter-menu-label">{label}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const input = inputRef.current;
          if (input && applyInput(input)) onClose();
        }}
      >
        <input
          ref={inputRef}
          className="filter-custom-input"
          type="number"
          inputMode="numeric"
          enterKeyHint="done"
          min={bounds.min}
          max={bounds.max}
          step={1}
          required
          defaultValue={savedValue}
          onClick={() => {
            if (savedValue !== "" && savedValue !== value) onApply(savedValue);
          }}
          placeholder="Custom Value"
          aria-label={`Custom ${label.toLowerCase()}`}
          aria-description="Press Enter to apply."
        />
      </form>
      <div className="filter-options-vertical">
        {options.map((option) => (
          <button
            key={option}
            type="button"
            className={option === value ? "active" : ""}
            aria-pressed={option === value}
            onClick={() => {
              onApply(option === value ? defaultValue : option);
              onClose();
            }}
          >
            {option}
          </button>
        ))}
      </div>
    </div>
  );
}
