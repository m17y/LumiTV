package app.lumi.tv.ui

import app.lumi.tv.data.DoubanDataSource
import app.lumi.tv.model.MediaItem
import app.lumi.tv.model.Page
import app.lumi.tv.model.PersonInfo
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.launch

/** The available works render immediately; optional header information shares the page's cancellation. */
internal suspend fun loadPersonPage(
    data: DoubanDataSource,
    id: String,
    onInfo: (PersonInfo) -> Unit,
    onWorks: (Page<MediaItem>) -> Unit,
    onInfoFailure: (Throwable) -> Unit,
) = coroutineScope {
    launch {
        try { onInfo(data.person(id)) }
        catch (cancelled: CancellationException) { throw cancelled }
        catch (error: Exception) { onInfoFailure(error) }
    }
    onWorks(data.personWorks(id, null))
}
