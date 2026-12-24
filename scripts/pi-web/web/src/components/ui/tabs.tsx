import { createContext, useContext, type ReactNode } from "react";

interface TabsContextValue {
  value: string;
  onChange: (value: string) => void;
}

const TabsContext = createContext<TabsContextValue | null>(null);

export function Tabs({
  value,
  onChange,
  label,
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  label?: string;
  children: ReactNode;
}) {
  return (
    <TabsContext.Provider value={{ value, onChange }}>
      <div role="tablist" aria-label={label}>
        {children}
      </div>
    </TabsContext.Provider>
  );
}

export function Tab({
  value: tabValue,
  children,
  controls,
}: {
  value: string;
  children: ReactNode;
  controls?: string;
}) {
  const ctx = useContext(TabsContext);
  const selected = ctx?.value === tabValue;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      aria-controls={controls}
      onClick={() => ctx?.onChange(tabValue)}
    >
      {children}
    </button>
  );
}

export function TabPanel({
  id,
  labelledBy,
  children,
}: {
  id: string;
  labelledBy?: string;
  children: ReactNode;
}) {
  return (
    <div role="tabpanel" id={id} aria-labelledby={labelledBy}>
      {children}
    </div>
  );
}
