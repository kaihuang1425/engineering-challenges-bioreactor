"""Controller boundary used by the WebSocket service; firmware owns safety."""
from interface.model import BioreactorModel


class DashboardController:
    def __init__(self, model=None):
        self.model = model or BioreactorModel()

    def prepare_command(self, request):
        return self.model.build_command(request)
