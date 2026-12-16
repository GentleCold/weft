//! The system keeps a weak reference to its delegate. Retain it on the
//! main thread, and return a result only after the user has made a choice.
use std::{ffi::c_void, path::PathBuf, sync::Mutex};

use objc2::{
    define_class, msg_send, rc::Retained, runtime::ProtocolObject, MainThreadMarker, MainThreadOnly,
};
use objc2_foundation::{NSArray, NSObject, NSObjectProtocol, NSURL};
use objc2_ui_kit::{UIDocumentPickerDelegate, UIDocumentPickerViewController, UIViewController};
use tokio::sync::oneshot::Sender;

thread_local! {
    static DELEGATE: Retained<ExportDelegate> = {
        let delegate = ExportDelegate::alloc(MainThreadMarker::new().unwrap());
        // SAFETY: The delegate has no ivars and inherits NSObject's init.
        unsafe { msg_send![delegate, init] }
    };
}

// Window teardown can come from another thread. The address is only a
// correlation id. A late callback cannot resolve a newer export.
static RESULT: Mutex<Option<(usize, Sender<bool>)>> = Mutex::new(None);

pub(super) fn release() {
    RESULT.lock().unwrap().take();
}

fn identity(picker: &UIDocumentPickerViewController) -> usize {
    std::ptr::from_ref(picker) as usize
}

fn finish(picker: &UIDocumentPickerViewController, saved: bool) {
    let result = RESULT
        .lock()
        .unwrap()
        .take_if(|(id, _)| *id == identity(picker));
    if let Some((_, complete)) = result {
        let _ = complete.send(saved);
    }
}

define_class!(
    // SAFETY: NSObject has no subclassing requirements. This delegate lives
    // only on the main thread and implements no custom destructor.
    #[unsafe(super = NSObject)]
    #[thread_kind = MainThreadOnly]
    struct ExportDelegate;

    // SAFETY: The delegate inherits NSObject's implementation.
    unsafe impl NSObjectProtocol for ExportDelegate {}

    // SAFETY: Both selectors match UIDocumentPickerDelegate's signatures.
    unsafe impl UIDocumentPickerDelegate for ExportDelegate {
        #[unsafe(method(documentPicker:didPickDocumentsAtURLs:))]
        fn picked(&self, picker: &UIDocumentPickerViewController, urls: &NSArray<NSURL>) {
            finish(picker, !urls.is_empty());
        }

        #[unsafe(method(documentPickerWasCancelled:))]
        fn cancelled(&self, picker: &UIDocumentPickerViewController) {
            finish(picker, false);
        }
    }
);

/// The host must be a live UIViewController on the main thread.
pub(super) unsafe fn present(controller: *mut c_void, path: PathBuf, complete: Sender<bool>) {
    // SAFETY: The caller lends its host for the duration of this function.
    let Some(host) = (unsafe { controller.cast::<UIViewController>().as_ref() }) else {
        return;
    };
    let Some(mtm) = MainThreadMarker::new() else {
        return;
    };
    let Some(url) = NSURL::from_file_path(path) else {
        return;
    };
    if complete.is_closed()
        || host.presentedViewController().is_some()
        || host.isBeingDismissed()
        || host.viewIfLoaded().and_then(|view| view.window()).is_none()
    {
        return;
    }
    let picker = UIDocumentPickerViewController::initForExportingURLs_asCopy(
        UIDocumentPickerViewController::alloc(mtm),
        &NSArray::from_retained_slice(&[url]),
        true,
    );
    DELEGATE.with(|delegate| picker.setDelegate(Some(ProtocolObject::from_ref(&**delegate))));
    // Require the explicit Cancel action so swiping a sheet away cannot
    // strand the pending result or the temporary copy.
    picker.setModalInPresentation(true);
    RESULT
        .lock()
        .unwrap()
        .replace((identity(&picker), complete));
    host.presentViewController_animated_completion(&picker, true, None);
    if picker.presentingViewController().is_none() {
        release();
    }
}
