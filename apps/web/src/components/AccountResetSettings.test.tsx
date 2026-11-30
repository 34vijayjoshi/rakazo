// @vitest-environment jsdom

import type { ReactNode } from "react";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AccountResetSettings } from "./AccountResetSettings";

vi.mock("@lingui/react/macro", () => ({
  useLingui: () => ({
    t: (strings: TemplateStringsArray) => strings.join(""),
    i18n: { locale: "en" },
  }),
  Trans: ({ children }: { children: ReactNode }) => children,
}));

const resetMock = vi.fn();

vi.mock("../lib/rpc", () => ({
  rpc: {
    account: {
      reset: (...args: unknown[]) => resetMock(...args),
    },
  },
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("AccountResetSettings", () => {
  let container: HTMLDivElement;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.appendChild(container);
    resetMock.mockReset();
    resetMock.mockResolvedValue({
      reset: ["memory"],
      counts: { memoryDocuments: 2, threads: 0, groups: 0, settingsReset: false },
    });
  });

  afterEach(() => {
    container.remove();
  });

  it("supports multi-select granular scopes and Select all with confirmation", async () => {
    const onReset = vi.fn().mockResolvedValue(undefined);
    const root = createRoot(container);

    await act(async () => {
      root.render(<AccountResetSettings onReset={onReset} />);
    });

    const clickTestId = async (id: string) => {
      const el = container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
      expect(el).not.toBeNull();
      await act(async () => {
        el?.click();
        await Promise.resolve();
        await Promise.resolve();
      });
    };

    // Default has "memory" selected; also select "chats" (2 out of 6)
    await clickTestId("account-reset-scope-chats");
    await clickTestId("account-reset-start");
    expect(container.querySelector('[data-testid="account-reset-confirm-bar"]')).not.toBeNull();
    await clickTestId("account-reset-confirm");
    expect(resetMock).toHaveBeenCalledWith({ scopes: ["memory", "chats"] });
    expect(onReset).toHaveBeenCalledTimes(1);

    // Select all
    resetMock.mockClear();
    await clickTestId("account-reset-scope-all");
    await clickTestId("account-reset-start");
    await clickTestId("account-reset-confirm");
    expect(resetMock).toHaveBeenCalledWith({
      scopes: ["memory", "chats", "groups", "approvals", "consents", "preferences"],
    });

    await act(async () => {
      root.unmount();
    });
  });
});
