export function StartScreen({
  onLocal,
  onRemote,
  onShare,
  remoteEnabled,
}: {
  onLocal: () => void
  onRemote: () => void
  onShare: () => void
  remoteEnabled: boolean
}) {
  return (
    <div className="gate">
      <div className="card start">
        <h1>Vault</h1>
        <p className="muted">
          Open an account that lives on this device, or connect to a vault another device is
          sharing on your network.
        </p>
        <button type="button" onClick={onLocal}>
          Local account
        </button>
        <button
          type="button"
          className="ghost"
          onClick={onRemote}
          disabled={!remoteEnabled}
          title={remoteEnabled ? undefined : 'Available in the desktop and mobile app'}
        >
          Connect to server
        </button>
        <button
          type="button"
          className="ghost"
          onClick={onShare}
          disabled={!remoteEnabled}
          title={remoteEnabled ? undefined : 'Available in the desktop and mobile app'}
        >
          Open a share link
        </button>
        <p className="muted small">
          {remoteEnabled
            ? 'Nothing leaves the device you open. A connection only carries ciphertext.'
            : 'Connecting needs the desktop or mobile app. This browser build opens the vault held by this site.'}
        </p>
      </div>
    </div>
  )
}
