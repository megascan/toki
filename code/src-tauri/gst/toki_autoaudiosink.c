/* SPDX-License-Identifier: MIT
 *
 * Registers `autoaudiosink` when gst-plugins-good is missing so WebKitGTK
 * does not abort. Wraps pipewiresink → alsasink → fakeaudiosink → fakesink.
 */
#include <gst/gst.h>
#include <stdio.h>

typedef struct _TokiAutoAudioSink {
  GstBin parent;
  GstElement *child;
} TokiAutoAudioSink;

typedef struct _TokiAutoAudioSinkClass {
  GstBinClass parent_class;
} TokiAutoAudioSinkClass;

#define TOKI_TYPE_AUTO_AUDIO_SINK (toki_auto_audio_sink_get_type())
G_DEFINE_TYPE(TokiAutoAudioSink, toki_auto_audio_sink, GST_TYPE_BIN)

static GstElement *
make_child(void)
{
  static const char *candidates[] = {
      "pipewiresink", "alsasink", "fakeaudiosink", "fakesink", NULL};
  for (int i = 0; candidates[i]; i++) {
    GstElementFactory *f = gst_element_factory_find(candidates[i]);
    if (!f)
      continue;
    gst_object_unref(f);
    GstElement *el = gst_element_factory_make(candidates[i], NULL);
    if (el) {
      fprintf(stderr, "toki-autoaudiosink: using %s\n", candidates[i]);
      return el;
    }
  }
  fprintf(stderr, "toki-autoaudiosink: no child sink available\n");
  return NULL;
}

static void
toki_auto_audio_sink_init(TokiAutoAudioSink *self)
{
  GstPad *child_pad;
  GstPad *ghost;

  self->child = make_child();
  if (!self->child)
    return;

  gst_bin_add(GST_BIN(self), self->child);

  child_pad = gst_element_get_static_pad(self->child, "sink");
  if (!child_pad) {
    fprintf(stderr, "toki-autoaudiosink: child has no sink pad\n");
    return;
  }

  ghost = gst_ghost_pad_new("sink", child_pad);
  gst_object_unref(child_pad);
  gst_pad_set_active(ghost, TRUE);
  gst_element_add_pad(GST_ELEMENT(self), ghost);
}

static void
toki_auto_audio_sink_class_init(TokiAutoAudioSinkClass *klass)
{
  GstElementClass *element_class = GST_ELEMENT_CLASS(klass);

  gst_element_class_set_static_metadata(
      element_class,
      "Toki Auto Audio Sink",
      "Sink/Audio",
      "Fallback autoaudiosink (Toki) when gst-plugins-good is missing",
      "Toki");

  gst_element_class_add_pad_template(
      element_class,
      gst_pad_template_new(
          "sink", GST_PAD_SINK, GST_PAD_ALWAYS, GST_CAPS_ANY));
}

static gboolean
plugin_init(GstPlugin *plugin)
{
  gboolean ok;

  /* If a real factory already exists and is loadable, do nothing. */
  {
    GstElementFactory *existing = gst_element_factory_find("autoaudiosink");
    if (existing) {
      GstPluginFeature *feat = GST_PLUGIN_FEATURE(existing);
      /* If it's us, fine; if another plugin, leave it. */
      gst_object_unref(existing);
      (void)feat;
      /* Only skip when the real element can be constructed. */
      {
        GstElement *probe = gst_element_factory_make("autoaudiosink", NULL);
        if (probe) {
          gst_object_unref(probe);
          fprintf(stderr, "toki-autoaudiosink: system autoaudiosink present\n");
          return TRUE;
        }
      }
    }
  }

  ok = gst_element_register(
      plugin, "autoaudiosink", GST_RANK_PRIMARY + 10, TOKI_TYPE_AUTO_AUDIO_SINK);
  fprintf(stderr, "toki-autoaudiosink: register => %s\n", ok ? "ok" : "FAIL");
  return ok;
}

#ifndef PACKAGE
#define PACKAGE "toki"
#endif

GST_PLUGIN_DEFINE(
    GST_VERSION_MAJOR,
    GST_VERSION_MINOR,
    tokiautoaudio,
    "Toki fallback autoaudiosink",
    plugin_init,
    "0.1.0",
    "MIT/X11",
    "Toki",
    "https://github.com/local/toki")
