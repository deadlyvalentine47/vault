import { useEffect, useRef } from 'react'

interface Props {
  message: string
  onDone: () => void
  duration?: number
}

// A short-lived notice. The callback is held in a ref so re-renders of the
// parent do not restart the timer.
export function Toast({ message, onDone, duration = 3000 }: Props) {
  const done = useRef(onDone)

  useEffect(() => {
    done.current = onDone
  }, [onDone])

  useEffect(() => {
    const timer = setTimeout(() => done.current(), duration)
    return () => clearTimeout(timer)
  }, [message, duration])

  return (
    <div className="toast" role="status" aria-live="polite">
      {message}
    </div>
  )
}
