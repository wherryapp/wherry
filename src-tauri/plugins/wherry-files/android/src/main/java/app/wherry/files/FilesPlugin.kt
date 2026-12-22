// The Android half of wherry-files: writes bytes the page hands over into the
// phone's Downloads or Pictures through MediaStore. The page's side, and every
// decision (which folder, what name), is client/src/ui/save-file.ts and
// native-save.ts.
//
// Why the page hands them over at all: an attachment exists only as a
// decrypted Blob in the webview, and nothing native can read a `blob:` URL.
// They come in base64 pieces because Android's IPC carries JSON strings only.
//
// Where the plaintext is, at each moment. It goes straight into the MediaStore
// entry the person asked for and never through a file of this app's own, so
// there is no copy in the cache to clean up. Until `finish` the entry is
// *pending*: hidden from every other app and named `.pending-...`. Anything
// that stops a save deletes that entry; a process killed mid-save leaves one,
// and the next page load removes it (`capabilities`).
//
// Nothing here opens, launches or reads back a file, and no log line names one.
package app.wherry.files

import android.annotation.TargetApi
import android.app.Activity
import android.content.ContentResolver
import android.content.ContentUris
import android.content.ContentValues
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.ParcelFileDescriptor
import android.provider.MediaStore
import android.system.ErrnoException
import android.system.OsConstants
import android.util.Base64
import android.util.Log
import app.tauri.annotation.Command
import app.tauri.annotation.TauriPlugin
import app.tauri.plugin.Invoke
import app.tauri.plugin.JSObject
import app.tauri.plugin.Plugin
import java.io.FileOutputStream
import java.io.IOException
import java.util.concurrent.Executors

@TauriPlugin
class FilesPlugin(private val activity: Activity) : Plugin(activity) {

    /** One file being written. Touched only on [worker]. */
    private class Save(val uri: Uri, val file: ParcelFileDescriptor) {
        val out = FileOutputStream(file.fileDescriptor)
        var written = 0L
    }

    /** Tauri calls a command on the main thread. Everything here is disk work
     *  or a large string to parse, so it all runs on this one thread, which
     *  is also what keeps [saves] single-threaded. */
    private val worker = Executors.newSingleThreadExecutor()
    private val saves = HashMap<Int, Save>()
    private var nextId = 1

    private val resolver: ContentResolver
        get() = activity.applicationContext.contentResolver

    /**
     * {} -> { saves }: false below API 29, where MediaStore has no Downloads
     * and a public folder needs a storage permission this app does not ask for.
     *
     * The page asks once per load, so this is also where a new page starts:
     * whatever an earlier one (reloaded, or a killed process) left half
     * written can never be finished, and is deleted.
     */
    @Command
    fun capabilities(invoke: Invoke) {
        val able = Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q
        val answer = JSObject()
        answer.put("saves", able)
        invoke.resolve(answer)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            worker.execute {
                saves.keys.toList().forEach(::discard)
                removeLeftovers()
            }
        }
    }

    /** { name, collection: "downloads"|"pictures", mimeType: string|null } -> { id } */
    @Command
    fun begin(invoke: Invoke) = onWorker(invoke) { args ->
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) throw IOException("needs API 29")
        val id = nextId++
        saves[id] = create(
            args.getString("name", null) ?: "",
            args.getString("collection", null) ?: "",
            if (args.isNull("mimeType")) null else args.getString("mimeType", null),
        )
        JSObject().put("id", id)
    }

    /** { id, offset, data }: the next piece. `offset` must be where the last
     *  one ended, so a piece lost or repeated fails the save rather than
     *  leaving a damaged file that looks whole. */
    @Command
    fun append(invoke: Invoke) = onWorker(invoke) { args ->
        val save = open(args)
        if (args.getLong("offset") != save.written) throw IOException("a piece is out of order")
        val bytes = Base64.decode(args.getString("data", null) ?: "", Base64.DEFAULT)
        save.out.write(bytes)
        save.written += bytes.size
        null
    }

    /** { id, size }: every byte is on the disk, so show the file. */
    @Command
    fun finish(invoke: Invoke) = onWorker(invoke) { args ->
        val save = open(args)
        if (args.getLong("size") != save.written) throw IOException("the file is incomplete")
        // Before publishing: a full disk may be reported only here.
        save.file.fileDescriptor.sync()
        save.out.close()
        save.file.close()
        // MediaStore renames the file as it publishes it, numbering the name
        // if another file already has it. No row means it was deleted under us.
        val shown = ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) }
        if (resolver.update(save.uri, shown, null, null) != 1) throw IOException("the file is gone")
        saves.remove(args.getInt("id"))
        null
    }

    /** { id }: give up and leave nothing. An unknown id is already gone. */
    @Command
    fun abandon(invoke: Invoke) = onWorker(invoke) { args ->
        discard(args.getInt("id"))
        null
    }

    private fun open(args: JSObject): Save =
        saves[args.getInt("id")] ?: throw IOException("no such save")

    /** Runs a command on [worker]. The page abandons a save that failed. */
    private fun onWorker(invoke: Invoke, body: (JSObject) -> Any?) {
        worker.execute {
            try {
                invoke.resolve(body(invoke.getArgs()) as JSObject?)
            } catch (error: Exception) {
                val full = isDiskFull(error)
                // The class only: a MediaStore message can carry the path.
                Log.w(TAG, "[wherry] files: ${invoke.command} failed: ${error.javaClass.simpleName}")
                invoke.reject("the file could not be saved", if (full) "no_space" else "failed")
            }
        }
    }

    @TargetApi(Build.VERSION_CODES.Q)
    private fun create(name: String, collection: String, mimeType: String?): Save {
        // The page has cleaned the name already. This is only the part that
        // would matter if it had not: a name is never a path.
        if (name.isBlank() || name.contains('/') || name.startsWith(".")) {
            throw IOException("not a file name")
        }
        val pictures = when (collection) {
            "pictures" -> true
            "downloads" -> false
            else -> throw IOException("no such collection")
        }
        val values = ContentValues().apply {
            put(MediaStore.MediaColumns.DISPLAY_NAME, name)
            put(MediaStore.MediaColumns.IS_PENDING, 1)
            put(
                MediaStore.MediaColumns.RELATIVE_PATH,
                if (pictures) "${Environment.DIRECTORY_PICTURES}/Wherry" else Environment.DIRECTORY_DOWNLOADS,
            )
            // Absent for a download, so MediaStore reads the type off the name.
            // Given one that disagrees with the name, it would add that type's
            // own extension: "report.pdf" sent as an Android package would be
            // saved as "report.pdf.apk".
            if (mimeType != null) put(MediaStore.MediaColumns.MIME_TYPE, mimeType)
        }
        val uri = resolver.insert(if (pictures) pictureStore else downloadStore, values)
            ?: throw IOException("MediaStore made no entry")
        try {
            val file = resolver.openFileDescriptor(uri, "w") ?: throw IOException("no file")
            return Save(uri, file)
        } catch (error: Exception) {
            delete(uri)
            throw error
        }
    }

    private fun discard(id: Int) {
        val save = saves.remove(id) ?: return
        try {
            save.out.close()
            save.file.close()
        } catch (_: IOException) {
            // A full disk can fail the close too; the delete is what matters.
        }
        delete(save.uri)
    }

    private fun delete(uri: Uri) {
        try {
            resolver.delete(uri, null, null)
        } catch (error: Exception) {
            Log.w(TAG, "[wherry] files: an unfinished file was not removed: ${error.javaClass.simpleName}")
        }
    }

    /** Pending entries this app made and nobody is writing any more. The
     *  system would expire them by itself, but only after a week. */
    @TargetApi(Build.VERSION_CODES.Q)
    private fun removeLeftovers() {
        val columns = MediaStore.MediaColumns.IS_PENDING + "=1 AND " +
            MediaStore.MediaColumns.OWNER_PACKAGE_NAME + "=?"
        for (store in listOf(downloadStore, pictureStore)) {
            try {
                // Deprecated in API 30 for a query argument API 29 lacks, and
                // still honoured; one call serves both.
                @Suppress("DEPRECATION")
                val all = MediaStore.setIncludePending(store)
                resolver.query(
                    all,
                    arrayOf(MediaStore.MediaColumns._ID),
                    columns,
                    arrayOf(activity.packageName),
                    null,
                )?.use { rows ->
                    while (rows.moveToNext()) delete(ContentUris.withAppendedId(store, rows.getLong(0)))
                }
            } catch (error: Exception) {
                Log.w(TAG, "[wherry] files: leftovers not read: ${error.javaClass.simpleName}")
            }
        }
    }

    private val downloadStore: Uri
        @TargetApi(Build.VERSION_CODES.Q)
        get() = MediaStore.Downloads.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)

    private val pictureStore: Uri
        @TargetApi(Build.VERSION_CODES.Q)
        get() = MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY)

    private fun isDiskFull(error: Throwable): Boolean =
        generateSequence(error) { it.cause }.take(8)
            .any { it is ErrnoException && it.errno == OsConstants.ENOSPC }

    private companion object {
        const val TAG = "wherry-files"
    }
}
