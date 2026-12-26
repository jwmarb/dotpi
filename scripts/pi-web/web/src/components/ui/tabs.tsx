import type { ReactNode } from "react";
import * as TabsPrimitive from "@radix-ui/react-tabs";

// Thin Radix Tabs wrapper. UtilitySidebar uses forceMount content so panels
// stay mounted with hidden/inert while xterm state survives.
export function Tabs({ value, onChange, children, className }: { value: string; onChange: (value: string) => void; children: ReactNode; className?: string }) {
  return (
    <TabsPrimitive.Root value={value} onValueChange={onChange} activationMode="manual" className={className}>
      {children}
    </TabsPrimitive.Root>
  );
}

export function TabsList({ children, className, label }: { children: ReactNode; className?: string; label?: string }) {
  return <TabsPrimitive.List aria-label={label} className={className}>{children}</TabsPrimitive.List>;
}
export function TabsTrigger({ value, children, className, onClick, ...props }: { value: string; children: ReactNode; className?: string; onClick?: () => void; [key: string]: unknown }) {
  return (
    <TabsPrimitive.Trigger value={value} className={className} onClick={onClick} {...props}>
      {children}
    </TabsPrimitive.Trigger>
  );
}

export function TabsContent({ value, children, className, forceMount, ...props }: { value: string; children: ReactNode; className?: string; forceMount?: true; [key: string]: unknown }) {
  return <TabsPrimitive.Content value={value} forceMount={forceMount} className={className} {...props}>{children}</TabsPrimitive.Content>;
}
