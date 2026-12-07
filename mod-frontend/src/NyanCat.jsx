import { useEffect, useRef, useState } from 'react'
import './NyanCat.css'
function NyanCat() {
    const [visible, setVisible] = useState(true)
    const [reverse, setReverse] = useState(false)
    const [animationKey, setAnimationKey] = useState(0)

    const idleTimer = useRef(null)
    const passTimer = useRef(null)

    useEffect(() => {
        const startPass = () => {
            setVisible(true)
            setAnimationKey(current => current + 1)

            passTimer.current = setTimeout(() => {
                setReverse(current => !current)
                startPass()
            }, 9000)
        }

        const resetIdle = () => {
            setVisible(false)

            clearTimeout(idleTimer.current)
            clearTimeout(passTimer.current)

            idleTimer.current = setTimeout(() => {
                startPass()
            }, 10000)
        }

        const events = [
            'mousemove',
            'mousedown',
            'keydown',
            'scroll',
            'touchstart',
            'click'
        ]

        events.forEach(event => {
            window.addEventListener(event, resetIdle)
        })

        startPass()

        return () => {
            clearTimeout(idleTimer.current)
            clearTimeout(passTimer.current)

            events.forEach(event => {
                window.removeEventListener(event, resetIdle)
            })
        }
    }, [])

    return (
        <div
            key={animationKey}
            className={`nyan-container ${reverse ? 'reverse' : ''} ${visible ? 'visible' : 'hidden'}`}
        >
            <img
                className="nyan-cat"
                src="/nyancat.webp"
                alt=""
            />

            <div className="rainbow-trail"></div>
        </div>
    )
}

export default NyanCat