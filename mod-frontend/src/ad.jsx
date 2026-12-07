import { useState } from 'react'
import './ad.css'

function Ad() {
	const [visible, setVisible] = useState(true)

	if (!visible) {
		return null
	}

	return (
		<aside className='ezmp3yt-ad'>
			<button
				className='ezmp3yt-ad-close'
				onClick={() => setVisible(false)}
				aria-label='Close advertisement'
			>
				×
			</button>

			<div className='ezmp3yt-ad-content'>
				<img
					className='ezmp3yt-ad-icon'
					src='https://www.aht.li/3980094/rofl.png'
					alt='ezmp3yt'
				/>

				<div className='ezmp3yt-ad-info'> 
					<span className='ezmp3yt-ad-label'>
						Youtube ➜ mp3
					</span>

					<h2>EZMP3.YT</h2>

					<p>
						Wana dl a whole mp3 instead ? 😈
					</p>
				</div>
			</div>

			<div className='ezmp3yt-ad-actions'>
				<a
					href='https://ezmp3.yt'
					target='_blank'
					rel='noopener noreferrer'
					className='ezmp3yt-ad-button'
				>
					Same principle, try it now!
				</a>
			</div>
		</aside>
	)
}

export default Ad