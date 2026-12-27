using System;
using Outlook = Microsoft.Office.Interop.Outlook;

namespace Jarvis.OutlookAddIn
{
    [Microsoft.VisualStudio.Tools.Applications.Runtime.StartupObject(0)]
    public sealed partial class ThisAddIn : Microsoft.Office.Tools.Outlook.OutlookAddInBase
    {
        internal Outlook.Application Application;
        internal Microsoft.Office.Tools.Outlook.Factory Factory;

        public ThisAddIn(
            Microsoft.Office.Tools.Outlook.Factory factory,
            IServiceProvider serviceProvider)
            : base(factory, serviceProvider, "AddIn", "ThisAddIn")
        {
            Factory = factory;
            Globals.Factory = factory;
        }

        private void InternalStartup()
        {
            Startup += ThisAddIn_Startup;
            Shutdown += ThisAddIn_Shutdown;
        }

        protected override void Initialize()
        {
            base.Initialize();
            Application = GetHostItem<Outlook.Application>(
                typeof(Outlook.Application),
                "Application");
            Globals.ThisAddIn = this;
            InternalStartup();
        }

        protected override void FinishInitialization()
        {
            OnStartup();
        }

        protected override void InitializeDataBindings()
        {
        }

        protected override void InitializeCachedData()
        {
        }

        protected override void OnShutdown()
        {
            base.OnShutdown();
        }
    }

    internal sealed class Globals
    {
        internal static ThisAddIn ThisAddIn { get; set; }
        internal static Microsoft.Office.Tools.Outlook.Factory Factory { get; set; }
    }
}
