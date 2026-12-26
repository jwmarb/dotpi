import { cleanup } from "@testing-library/react";
import { afterEach, describe, expect, test } from "vitest";
import { inertBackground } from "./modal-layer";

afterEach(() => cleanup());

function buildTree() {
  const app = document.createElement("div");
  app.id = "app";
  const sibling = document.createElement("button");
  sibling.id = "sibling";
  sibling.textContent = "background";
  app.appendChild(sibling);
  const dialog = document.createElement("div");
  dialog.id = "dialog";
  document.body.appendChild(app);
  document.body.appendChild(dialog);
  return { app, sibling, dialog };
}

describe("inertBackground", () => {
  test("inerts siblings along the dialog-to-body path and releases cleanly", () => {
    const { sibling, dialog } = buildTree();
    const release = inertBackground(dialog);
    expect(sibling.closest("[inert]")).not.toBeNull();
    expect(dialog.hasAttribute("inert")).toBe(false);
    release();
    expect(sibling.closest("[inert]")).toBeNull();
    appCleanup();
  });

  test("overlap: releasing one overlay keeps the shared background inert", () => {
    const { sibling, dialog } = buildTree();
    const dialog2 = document.createElement("div");
    dialog2.id = "dialog2";
    document.body.appendChild(dialog2);
    const release1 = inertBackground(dialog);
    const release2 = inertBackground(dialog2);
    expect(sibling.closest("[inert]")).not.toBeNull();
    release1();
    expect(sibling.closest("[inert]")).not.toBeNull();
    release2();
    expect(sibling.closest("[inert]")).toBeNull();
    dialog2.remove();
    appCleanup();
  });
  test("preserves prior inert state on release", () => {
    const { app, sibling, dialog } = buildTree();
    app.setAttribute("inert", "");
    const release = inertBackground(dialog);
    expect(sibling.closest("[inert]")).not.toBeNull();
    release();
    expect(app.hasAttribute("inert")).toBe(true);
    appCleanup();
  });
  test("does not inert Radix focus guards or a second active dialog", () => {
    const { sibling, dialog } = buildTree();
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    const firstControl = document.createElement("button");
    firstControl.textContent = "first";
    dialog.appendChild(firstControl);
    const guardStart = document.createElement("span");
    guardStart.setAttribute("data-radix-focus-guard", "");
    guardStart.tabIndex = 0;
    const guardEnd = document.createElement("span");
    guardEnd.setAttribute("data-radix-focus-guard", "");
    guardEnd.tabIndex = 0;
    const dialog2 = document.createElement("div");
    dialog2.id = "dialog2";
    dialog2.setAttribute("role", "dialog");
    dialog2.setAttribute("aria-modal", "true");
    const secondControl = document.createElement("button");
    secondControl.textContent = "second";
    dialog2.appendChild(secondControl);
    document.body.prepend(guardStart);
    document.body.appendChild(dialog2);
    document.body.appendChild(guardEnd);
    try {
      const release = inertBackground(dialog2);
      expect(sibling.closest("[inert]")).not.toBeNull();
      expect(guardStart.hasAttribute("inert")).toBe(false);
      expect(guardEnd.hasAttribute("inert")).toBe(false);
      expect(dialog.hasAttribute("inert")).toBe(false);
      expect(dialog.closest("[inert]")).toBeNull();
      expect(dialog2.hasAttribute("inert")).toBe(false);
      // The other dialog's controls and the guards remain focusable.
      firstControl.focus();
      expect(document.activeElement).toBe(firstControl);
      guardStart.focus();
      expect(document.activeElement).toBe(guardStart);
      release();
      expect(sibling.closest("[inert]")).toBeNull();
    } finally {
      dialog2.remove();
      guardStart.remove();
      guardEnd.remove();
      appCleanup();
    }
  });

  test("does not inert a portal wrapper containing another active dialog", () => {
    const { sibling, dialog } = buildTree();
    const portal = document.createElement("div");
    const other = document.createElement("div");
    other.setAttribute("role", "dialog");
    other.setAttribute("aria-modal", "true");
    portal.appendChild(other);
    document.body.appendChild(portal);
    try {
      const release = inertBackground(dialog);
      expect(sibling.closest("[inert]")).not.toBeNull();
      expect(portal.hasAttribute("inert")).toBe(false);
      expect(other.closest("[inert]")).toBeNull();
      release();
      expect(sibling.closest("[inert]")).toBeNull();
    } finally {
      portal.remove();
      appCleanup();
    }
  });

  function appCleanup() {
    document.getElementById("app")?.remove();
    document.getElementById("dialog")?.remove();
  }
});
