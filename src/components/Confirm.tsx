interface Props {
  title: string
  message: string
  confirmLabel?: string
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

// An in-app confirmation. Not window.confirm: WebKitGTK does not implement it,
// so a native popup would silently do nothing on Linux.
export function Confirm({ title, message, confirmLabel, danger, onConfirm, onCancel }: Props) {
  return (
    <div className="modal-backdrop" role="dialog" aria-modal="true" aria-label={title}>
      <div className="modal">
        <h2>{title}</h2>
        <p className="muted">{message}</p>
        <div className="toolbar">
          <button type="button" className={danger ? 'danger' : ''} onClick={onConfirm} autoFocus>
            {confirmLabel ?? 'Confirm'}
          </button>
          <button type="button" className="ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      </div>
    </div>
  )
}
