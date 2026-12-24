import { useState, type ReactNode } from "react";

export interface ComboboxProps {
  label: string;
  options: readonly { value: string; label: string }[];
  value?: string;
  onSelect?: (value: string) => void;
  children?: ReactNode;
}

export function Combobox({ label, options, value, onSelect, children }: ComboboxProps) {
  const [open, setOpen] = useState(false);
  return (
    <div className="combobox">
      <label htmlFor="combobox-input">{label}</label>
      <input
        id="combobox-input"
        type="text"
        role="combobox"
        aria-expanded={open}
        aria-controls="combobox-list"
        aria-haspopup="listbox"
        defaultValue={value}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
      />
      {open && (
        <ul id="combobox-list" role="listbox" aria-label={label}>
          {options.map((option) => (
            <li key={option.value} role="option" aria-selected={option.value === value}>
              <button type="button" onClick={() => onSelect?.(option.value)}>
                {option.label}
              </button>
            </li>
          ))}
        </ul>
      )}
      {children}
    </div>
  );
}
