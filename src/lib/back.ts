import { useEffect, useRef } from 'react'

/**
 * Android's back button closes the app unless the webview has history to pop.
 * A screen registers what "back" means for it; App keeps one spare history
 * entry so a press maps to the handler instead of the app exiting.
 *
 * The most recently mounted handler wins, which is the innermost screen.
 */
type Handler = () => boolean

const stack: Handler[] = []

export function useBackHandler(handler: () => boolean, active = true) {
  const latest = useRef(handler)

  useEffect(() => {
    latest.current = handler
  }, [handler])

  useEffect(() => {
    if (!active) return
    const entry: Handler = () => latest.current()
    stack.push(entry)
    return () => {
      const index = stack.indexOf(entry)
      if (index >= 0) stack.splice(index, 1)
    }
  }, [active])
}

/** Runs the innermost handler. False means nothing wanted the press. */
export function runBack(): boolean {
  const top = stack[stack.length - 1]
  return top ? top() : false
}
