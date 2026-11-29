import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { erc20Abi, formatUnits } from "viem";
import {
  useAccount,
  useConnect,
  useDisconnect,
  useSwitchChain,
  type Connector,
} from "wagmi";
import { riseTestnet } from "../config/chain";
import { shortAddr } from "../lib/format";
import { labsAddresses } from "../book/addresses";
import { explorerAddress, testnetClient } from "../kit/onchain";
import "./wallet.css";

import { LocalKeyAck, LocalKeyPanel } from './LocalKeyPanel'
import { LOCAL_KEY_CONNECTOR_ID } from '../wallet/localKeyConnector'
import { TESTNET_ETH_FAUCET, hasLocalKey, localKeyAddress } from '../wallet/localKey'

export const OPEN_EVENT = "dojima:connect";

/** Opens the wallet picker from anywhere (an action button pressed before a wallet is connected). */
export function openWalletPicker() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

function ConnectorIcon({ c }: { c: Connector }) {
  if (c.icon) return <img src={c.icon} alt="" width={28} height={28} />;
  return (
    <span className="wallet-glyph" aria-hidden="true">
      <svg viewBox="0 0 20 20" width="16" height="16">
        <path
          d="M3 6.5A2.5 2.5 0 0 1 5.5 4H15v3M3 6.5v7A2.5 2.5 0 0 0 5.5 16H17V7H5.5A2.5 2.5 0 0 1 3 6.5Z"
          fill="none"
          stroke="currentColor"
          strokeWidth="1.5"
          strokeLinejoin="round"
        />
        <circle cx="13.5" cy="11.5" r="1" fill="currentColor" />
      </svg>
    </span>
  );
}

/** A dot coloured from the address, so two accounts are easy to tell apart at a glance. */
function Blockie({ address }: { address: string }) {
  const h = parseInt(address.slice(2, 8), 16) % 360;
  return (
    <span
      className="wallet-blockie"
      style={{
        background: `linear-gradient(135deg, hsl(${h} 70% 55%), hsl(${(h + 70) % 360} 70% 45%))`,
      }}
      aria-hidden="true"
    />
  );
}

function useTestnetUsdc(address?: `0x${string}`, enabled = true) {
  const usdc = labsAddresses.risex.usdc;
  return useQuery({
    enabled: enabled && !!address && !!usdc,
    queryKey: ["labs", "wallet-usdc", address],
    queryFn: async () => {
      const [decimals, balance, eth] = await Promise.all([
        testnetClient.readContract({
          address: usdc!,
          abi: erc20Abi,
          functionName: "decimals",
        }),
        testnetClient.readContract({
          address: usdc!,
          abi: erc20Abi,
          functionName: "balanceOf",
          args: [address!],
        }),
        testnetClient.getBalance({ address: address! }),
      ]);
      return { usdc: Number(formatUnits(balance, decimals)), eth: Number(formatUnits(eth, 18)) };
    },
    refetchInterval: 20_000,
  });
}

/**
 * The header wallet control: a picker of detected wallets when disconnected, an account menu when connected.
 * `anyChain` opts into Labs behavior (including disposable local keys); `targetChain` only selects the external wallet network.
 */
export function WalletButton({
  anyChain: testnet = false,
  targetChain = riseTestnet,
}: {
  anyChain?: boolean;
  targetChain?: typeof riseTestnet;
}) {
  const { address, chainId, isConnected, connector: active } = useAccount();
  const { connect, connectors, isPending, error, reset } = useConnect();
  const { disconnect } = useDisconnect();
  const { switchChain } = useSwitchChain();
  const [picker, setPicker] = useState(false);
  const [menu, setMenu] = useState(false);
  const [copied, setCopied] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const wrongChain = !testnet && isConnected && chainId !== targetChain.id;
  const usdc = useTestnetUsdc(address, testnet && menu);
  // EIP-6963 wallets announce themselves by name; the generic injected connector is the fallback. The local key is
  // listed on its own, on testnet pages only.
  const named = connectors.filter((c) => c.id !== "injected" && c.id !== LOCAL_KEY_CONNECTOR_ID);
  const hasInjected = typeof window !== "undefined" && "ethereum" in window;
  const options = named.length ? named : hasInjected ? connectors.filter((c) => c.id === "injected") : [];
  const localConnector = connectors.find((c) => c.id === LOCAL_KEY_CONNECTOR_ID);
  const usingLocalKey = active?.id === LOCAL_KEY_CONNECTOR_ID;
  const [stage, setStage] = useState<"list" | "ack">("list");
  const [panel, setPanel] = useState(false);
  // Only the testnet wallet picker offers a browser test key.
  useEffect(() => {
    if (!testnet && usingLocalKey) disconnect();
  }, [testnet, usingLocalKey, disconnect]);
  const pickLocalKey = () => {
    if (!localConnector) return;
    if (hasLocalKey() && localKeyAddress()) start(localConnector);
    else setStage("ack");
  };

  const start = (c: Connector) =>
    connect(
      { connector: c, ...(testnet ? {} : { chainId: targetChain.id }) },
      { onSuccess: () => setPicker(false) },
    );
  // Always show the picker, even with one wallet: the visitor sees which wallet connects before it asks.
  const open = () => {
    reset();
    setStage("list");
    setPicker(true);
  };
  const dialogRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (!picker) return;
    triggerRef.current = document.activeElement as HTMLElement | null;
    const first = dialogRef.current?.querySelector<HTMLElement>(".wallet-options button, button");
    first?.focus();
    return () => triggerRef.current?.focus?.();
  }, [picker]);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus();
  }, [menu]);
  const menuKeys = (e: React.KeyboardEvent) => {
    const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"]') ?? []);
    const i = items.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
      items[next]?.focus();
    } else if (e.key === "Escape") {
      setMenu(false);
      menuRef.current?.querySelector<HTMLElement>(".wallet-account")?.focus();
    }
  };
  const trapKeys = (e: React.KeyboardEvent) => {
    if (e.key !== "Tab") return;
    const els = Array.from(dialogRef.current?.querySelectorAll<HTMLElement>("button:not(:disabled), a[href]") ?? []);
    if (!els.length) return;
    const first = els[0],
      last = els[els.length - 1];
    if (e.shiftKey && document.activeElement === first) {
      e.preventDefault();
      last.focus();
    } else if (!e.shiftKey && document.activeElement === last) {
      e.preventDefault();
      first.focus();
    }
  };

  useEffect(() => {
    const onOpen = () => !isConnected && open();
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => window.removeEventListener(OPEN_EVENT, onOpen);
  });
  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) =>
      !menuRef.current?.contains(e.target as Node) && setMenu(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setMenu(false);
    document.addEventListener("mousedown", close);
    document.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      document.removeEventListener("keydown", esc);
    };
  }, [menu]);
  useEffect(() => {
    if (!picker) return;
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setPicker(false);
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [picker]);

  return (
    <div className="topbar-actions wallet" ref={menuRef}>
      {wrongChain && (
        <button
          className="btn btn-warn"
          onClick={() => switchChain({ chainId: targetChain.id })}
        >
          Switch to {targetChain.testnet ? "RISE TESTNET" : targetChain.name}
        </button>
      )}
      {isConnected && address ? (
        <>
          <button
            className="wallet-account"
            aria-haspopup="menu"
            aria-expanded={menu}
            onClick={() => setMenu(!menu)}
          >
            <Blockie address={address} />
            {shortAddr(address)}
            <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true">
              <path
                d="M2.5 4.5 6 8l3.5-3.5"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.6"
              />
            </svg>
          </button>
          {menu && (
            <div className="wallet-menu" role="menu" aria-label="Wallet" onKeyDown={menuKeys}>
              <div className="wallet-menu-head">
                <Blockie address={address} />
                <div>
                  <strong>{shortAddr(address)}</strong>
                  <span>{active?.name ?? "Wallet"}</span>
                </div>
              </div>
              {testnet && (
                <dl className="wallet-balances">
                  <dt>Test USDC</dt>
                  <dd data-testid="menu-usdc">
                    {usdc.data === undefined ? (
                      <span className="p-skel p-skel-inline" />
                    ) : (
                      usdc.data.usdc.toLocaleString("en-US", {
                        maximumFractionDigits: 2,
                      })
                    )}
                  </dd>
                  <dt>Gas (ETH)</dt>
                  <dd>
                    {usdc.data === undefined ? (
                      <span className="p-skel p-skel-inline" />
                    ) : usdc.data.eth === 0 ? (
                      <span className="wallet-warn">None</span>
                    ) : (
                      usdc.data.eth.toLocaleString("en-US", {
                        maximumSignificantDigits: 3,
                      })
                    )}
                  </dd>
                  <dt>Network</dt>
                  <dd>RISE testnet</dd>
                </dl>
              )}
              <button
                role="menuitem"
                onClick={() => {
                  void navigator.clipboard?.writeText(address);
                  setCopied(true);
                  setTimeout(() => setCopied(false), 1200);
                }}
              >
                {copied ? "Copied" : "Copy address"}
              </button>
              {testnet && (
                <a role="menuitem" href="#/faucet" onClick={() => setMenu(false)}>
                  Get test USDC
                </a>
              )}
              {testnet && usingLocalKey && (
                <>
                  <p className="wallet-warn lk-menu-note" data-testid="local-key-menu-note">
                    Local key: stored in this browser, testnet only.
                  </p>
                  <button
                    role="menuitem"
                    onClick={() => {
                      setMenu(false);
                      setPanel(true);
                    }}
                  >
                    Manage local key
                  </button>
                  <a role="menuitem" href={TESTNET_ETH_FAUCET} target="_blank" rel="noreferrer">
                    Get testnet ETH ↗
                  </a>
                </>
              )}
              {testnet && (
                <a
                  role="menuitem"
                  href={explorerAddress(address)}
                  target="_blank"
                  rel="noreferrer"
                >
                  View on explorer ↗
                </a>
              )}
              <button
                role="menuitem"
                className="danger"
                onClick={() => {
                  setMenu(false);
                  disconnect();
                }}
              >
                Disconnect
              </button>
            </div>
          )}
        </>
      ) : (
        <button className="wallet-connect" disabled={isPending} onClick={open}>
          {isPending ? "Connecting…" : "Connect wallet"}
        </button>
      )}
      {picker &&
        // In a portal: the sticky header's backdrop filter would otherwise trap a fixed overlay inside it.
        createPortal(
          <div
            className="wallet-backdrop"
            onMouseDown={(e) =>
              e.target === e.currentTarget && setPicker(false)
            }
          >
            <div
              className="wallet-dialog"
              role="dialog"
              aria-modal="true"
              aria-label="Connect a wallet"
              ref={dialogRef}
              onKeyDown={trapKeys}
            >
              <div className="wallet-dialog-head">
                <h2>Connect a wallet</h2>
                <button aria-label="Close" onClick={() => setPicker(false)}>
                  <svg
                    viewBox="0 0 14 14"
                    width="14"
                    height="14"
                    aria-hidden="true"
                  >
                    <path
                      d="m2 2 10 10M12 2 2 12"
                      stroke="currentColor"
                      strokeWidth="1.6"
                      fill="none"
                    />
                  </svg>
                </button>
              </div>
              {stage === "ack" ? (
                <LocalKeyAck
                  onBack={() => setStage("list")}
                  onReady={() => {
                    setStage("list");
                    if (localConnector) start(localConnector);
                  }}
                />
              ) : (
              <div className="wallet-options">
                {options.map((c) => (
                  <button
                    key={c.uid}
                    disabled={isPending}
                    onClick={() => start(c)}
                  >
                    <ConnectorIcon c={c} />
                    <span>
                      {c.name === "Injected" ? "Browser wallet" : c.name}
                    </span>
                    <em>Detected</em>
                  </button>
                ))}
                {testnet && localConnector && (
                  <button
                    disabled={isPending}
                    onClick={pickLocalKey}
                    data-testid="local-key-option"
                  >
                    <span className="lk-icon" aria-hidden="true">
                      ⚿
                    </span>
                    <span>Local key (testnet)</span>
                    <em>{hasLocalKey() ? "In this browser" : "New key"}</em>
                  </button>
                )}
                {!options.length && (
                  <p className="wallet-empty">
                    No wallet extension found in this browser.
                    {testnet
                      ? " Use a local key for testnet, or install MetaMask or Rabby and reload."
                      : " Install a wallet extension such as MetaMask or Rabby, then reload."}
                  </p>
                )}
              </div>
              )}
              {error && (
                <p className="wallet-error">{error.message.split("\n")[0]}</p>
              )}
              <p className="wallet-foot">
                {testnet ? (
                  <>
                    Experiments run on RISE testnet with test funds only. No
                    wallet handy?{" "}
                    {" "}
                    with a throwaway key.
                  </>
                ) : (
                  "Dojima never holds your keys. You approve every transaction in your wallet."
                )}
              </p>
            </div>
          </div>,
          document.body,
        )}
      {testnet && panel &&
        usingLocalKey &&
        address &&
        createPortal(
          <div className="wallet-backdrop" onMouseDown={(e) => e.target === e.currentTarget && setPanel(false)}>
            <div className="wallet-dialog" role="dialog" aria-modal="true" aria-label="Local key">
              <LocalKeyPanel
                address={address}
                onClose={() => setPanel(false)}
                onRemoved={() => {
                  setPanel(false);
                  disconnect();
                }}
              />
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
