package app.panda.tv.ui

import android.animation.ValueAnimator
import android.app.ActivityManager
import android.content.Context
import android.os.Build

internal object TvMotion {
    @Volatile private var constrainedDevice: Boolean? = null

    fun isConstrained(ctx: Context): Boolean {
        constrainedDevice?.let { return it }
        val manager = ctx.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
        return (Build.VERSION.SDK_INT < 26 || manager?.isLowRamDevice == true ||
            (manager != null && manager.memoryClass <= 128)).also { constrainedDevice = it }
    }

    fun enabled(ctx: Context): Boolean =
        Build.VERSION.SDK_INT >= 26 && !isConstrained(ctx) && ValueAnimator.areAnimatorsEnabled()
}
